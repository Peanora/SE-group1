import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { createEngineeringModel } from '../lib/engineering-model.mjs';
import * as planner from '../lib/planner.mjs';
import { ProjectStore } from '../lib/store.mjs';
import { describeExecutionSubject } from '../lib/team-access.mjs';
import { createVerificationModel, verificationModelPolicy } from '../lib/verification-model.mjs';
import { HTTP_LIMITS } from '../lib/verification-contract.mjs';
import { contentRevision } from '../lib/planning-review.mjs';
import { approvedVerificationBehaviors } from '../lib/verification-behavior-witnesses.mjs';
import { createVerificationPlanningService } from '../lib/verification-planning-service.mjs';
import { createZip } from '../lib/zip.mjs';
import { HttpError } from '../lib/documents.mjs';
import { source, spec, proposal as engineeringDraft } from './helpers/engineering-role-case.mjs';

const config = { baseUrl: 'https://automatic-delivery.invalid/v1', model: 'automatic-delivery-fixture', apiKey: 'fixture-automatic-delivery-key' };
const consent = { mode: 'model', automaticDelivery: { modelUsageConfirmed: true } };
const question = '资源列表默认先显示哪一项？';
const answer = '资源列表优先显示编号最小的一项。';
const usage = { inputTokens: 7, outputTokens: 11 };
const modelResponse = value => new Response(JSON.stringify({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }],
  usage: { prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens },
}));
const browserStep = (id, op, fields, requirementIds = ['R-001']) => ({ id, session: 'visitor', requirementIds, op, ...fields });
const browserMapping = (behaviorId, operationStepIds, assertionStepIds) => ({ behaviorId, scenarioId: 'browser', operationStepIds, assertionStepIds });
const definition = {
  version: 1, id: 'resources', name: '资源联合验收', sessions: [],
  steps: [{ id: 'read', type: 'request', dependsOn: [], requirementIds: ['R-001'], request: {
    id: 'read', method: 'GET', path: '/api/resources', assertions: [{ id: 'status', op: 'status', value: 200 }],
  } }],
  browser: { version: 1, sessions: ['visitor'], steps: [
    { id: 'open', session: 'visitor', requirementIds: ['R-001'], op: 'goto', path: '/' },
    { id: 'see', session: 'visitor', requirementIds: ['R-001'], op: 'visible', testId: 'resource-row', value: true },
  ] },
  behaviorMappings: [browserMapping('R-001-B1', ['open'], ['see'])],
};

function resourceViewFixture(selectors, steps, mappings) {
  const engineeringFixture = structuredClone(engineeringDraft), verificationDefinition = structuredClone(definition);
  engineeringFixture.views[0].selectors.push(...selectors);
  verificationDefinition.browser.steps.push(...steps);
  verificationDefinition.behaviorMappings.push(...mappings);
  return { engineeringFixture, verificationDefinition };
}

async function waitFor(read, matches, label) {
  const deadline = Date.now() + 8000;
  let result;
  do {
    result = await read();
    if (matches(result)) return result;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail(`等待${label}超时：${JSON.stringify(result)}`);
}

async function fixture(t, { clarify = false, verificationDefinition = definition, allowDevelopment = true, teamEnabled = false, slowPlanningIntent,
  specFixture = spec, engineeringFixture = engineeringDraft, pauseAfterFirstVerificationStage = false, specificationGate, verificationGate, verificationFetch,
  verificationTimeoutMs, meeting, engineeringRepairDiagnostic, engineeringMaxCalls, allowDevelopmentReplacement = false, allowSameDevelopmentRetry = false,
  integrationRetryLimit = 1, getRetryEvidence, downloadArchive, wrapVerificationService = service => service, freezeDevelopment = false,
  projectSource = source, revalidateCandidate } = {}) {
  const temporaryRoot = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(temporaryRoot, 'automatic-delivery-http-'));
  let store;
  const calls = { spec: 0, engineering: 0, verification: 0, start: 0 };
  const executions = new Map();
  const retryAdvice = [];
  const retryRestorations = [];
  const checkpoints = new Map();
  let app, verification, pauseVerification = pauseAfterFirstVerificationStage;
  t.after(async () => {
    try { if (app) await app.close(); else await verification?.shutdown(); }
    finally {
      const target = await realpath(directory);
      assert.equal(path.dirname(target), temporaryRoot);
      assert.ok(path.basename(target).startsWith('automatic-delivery-http-'));
      await rm(target, { recursive: true, force: true });
    }
  });
  const getPlanning = (...args) => store.getPersistedRun(...args);
  async function openVerification() {
    const service = await createVerificationPlanningService({ rootDir: path.join(directory, 'verification-planning'),
      getPlanning, getPlanningSync: getPlanning, config, timeoutMs: verificationTimeoutMs,
      dependencies: { createModel: ({ config: modelConfig }) => async input => {
        calls.verification++;
        assert.equal(input.binding.specRevision.length, 64);
        if (verificationGate) await verificationGate;
        if (verificationFetch) return createVerificationModel({ config: modelConfig,
          fetchImpl: (url, request) => verificationFetch(calls.verification, url, request),
        })(input);
        const proposal = typeof verificationDefinition === 'function' ? verificationDefinition(calls.verification, input) : verificationDefinition;
        await input.onReceipt({ model: config.model, finishReason: 'stop', usage, content: JSON.stringify(proposal) });
        return { proposal, model: config.model, usage, policyHash: verificationModelPolicy.hash, coverage: 'structural_only' };
      } },
    });
    if (!pauseVerification) return service;
    return {
      ...service,
      async list(...args) {
        const result = await service.list(...args);
        if (result.proposals.some(proposal => proposal.generationStage === 'http' && proposal.status === 'draft')) {
          return { ...result, capabilities: { ...result.capabilities, canPropose: false, reason: '暂时没有可用的测试模型服务。' } };
        }
        return result;
      },
    };
  }
  const contractRevision = 'c'.repeat(64);
  const retryBudget = { timeoutMs: 60_000, maxCalls: 3, maxReviewCalls: 3, taskLimit: 20, attemptModelCalls: 3, maxIntegrationReworks: integrationRetryLimit };
  const retryRecipe = { id: 'serial', maxConcurrency: 1 };
  const plannedExecutionService = {
    ...(downloadArchive ? { async download(identity) {
      const { proposals } = await verification.list({ projectId: identity.projectId, runId: identity.runId });
      const row = [executions.get(identity.runId)].flat().find(item => item.id === identity.executionId);
      return downloadArchive(row, proposals.find(item => item.id === row.proposalId));
    } } : {}),
    ...(getRetryEvidence ? { async inspectRetryEvidence(identity, { assertAccess }) {
      const row = [executions.get(identity.runId)].flat().find(item => item.id === identity.executionId);
      assert.ok(row);
      assert.equal(assertAccess(), true);
      const { proposals } = await verification.list({ projectId: identity.projectId, runId: identity.runId });
      const manifestHash = proposals.find(item => item.id === row.proposalId).manifestHash;
      return getRetryEvidence({ row, manifestHash, assertAccess });
    } } : {}),
    prepareTaskRepairAdvice({ executionId, planRevision, manifestHash, updatedAt, repairAdvice }) {
      return { ...repairAdvice, executionId, planRevision, manifestHash, updatedAt };
    },
    list: async identity => {
      const { proposals } = await verification.list(identity);
      const supportedProposalIds = proposals.filter(item => item.current && item.approved && item.proposal.browser).map(item => item.id);
      const row = executions.get(identity.runId);
      const rows = Array.isArray(row) ? row : row ? [row] : [];
      if (allowDevelopmentReplacement) {
        const { run } = getPlanning(identity.projectId, identity.runId);
        for (const existing of rows) existing.current = existing.binding.planRevision === run.planRevision;
      }
      return { capabilities: { canStart: allowDevelopment && !!supportedProposalIds.length && !rows.some(item => item.active), contractRevision, supportedProposalIds,
        ...(allowSameDevelopmentRetry ? { budget: { ...retryBudget }, executionRecipes: [retryRecipe] } : {}) },
        executions: structuredClone(rows) };
    },
    start: async ({ projectId, runId, proposalId, revision, contractRevision: selected, executionRecipeId }, { subject, repairAdvice, retryOf, restoreScope, preserveCompleted }) => {
      if (repairAdvice) retryAdvice.push(repairAdvice);
      if (restoreScope) retryRestorations.push({ ...restoreScope, preserveCompleted });
      assert.equal(selected, contractRevision);
      assert.equal(describeExecutionSubject(subject).kind, teamEnabled ? 'team' : 'local');
      const { run } = getPlanning(projectId, runId);
      assert.equal(run.status, 'succeeded');
      assert.equal(run.approvals.plan.revision, run.planRevision);
      assert.equal(run.approvals.spec.revision, run.specRevision);
      const { proposals } = await verification.list({ projectId, runId });
      const approved = proposals.find(item => item.id === proposalId && item.revision === revision && item.approved);
      assert.ok(approved);
      if (freezeDevelopment) await verification.withApprovedExecution({ projectId, runId, proposalId, revision }, async () =>
        ({ status: 'failed', terminationConfirmed: true }));
      const prior = executions.get(runId);
      if (prior && allowDevelopmentReplacement) {
        assert.equal(prior.active, false);
        assert.ok(['failed', 'accepted'].includes(prior.status));
        assert.notEqual(prior.binding.planRevision, run.planRevision);
      } else if (prior && allowSameDevelopmentRetry) {
        const previous = [prior].flat().at(-1);
        assert.equal(previous.id, retryOf);
        assert.equal(previous.active, false);
        assert.equal(previous.status, 'failed');
        assert.equal(previous.binding.planRevision, run.planRevision);
        assert.equal(previous.proposalId, proposalId);
        assert.equal(previous.revision, revision);
        assert.equal(executionRecipeId, retryRecipe.id);
      } else assert.equal(executions.has(runId), false);
      calls.start++;
      const execution = { id: randomUUID(), projectId, runId, proposalId, revision, current: true, active: true, status: 'generating',
        binding: approved.binding, workflow: { stage: 'coding' }, actions: { canDownload: false },
        ...(allowSameDevelopmentRetry ? { budget: { ...retryBudget, executionRecipeId: retryRecipe.id, maxConcurrency: retryRecipe.maxConcurrency },
          totalModelCalls: 0, modelCalls: [] } : {}) };
      executions.set(runId, prior ? [...[prior].flat(), execution] : execution);
      return { execution: structuredClone(execution) };
    },
    withProjectCheckpoint: async (_id, work) => work(),
    ...(revalidateCandidate ? { revalidateCandidate: (input, options) => revalidateCandidate({ input, options, executions, calls }) } : {}),
    shutdown: async () => {},
  };
  let origin;
  async function open(environment = {}) {
    store = await new ProjectStore(directory).init();
    const save = store.save.bind(store);
    let delayedIntent = false;
    store.save = project => {
      const run = project.runs.at(-1), state = run?.automaticDelivery;
      const pendingKind = state?.pendingDispatch?.kind;
      const pendingCheckpoint = pendingKind === 'development' && state.developmentRetry ? 'development-retry' : pendingKind;
      const checklistApproved = state?.status === 'running' && state.checklistRecovery && !state.executionId
        && run.planRevision !== state.checklistRecovery.planRevision && run.approvals?.plan?.revision === run.planRevision;
      const continuedVerification = state?.status === 'running' && state.stage === 'verification'
        && state.verificationContinuationFrom && state.proposalId && !pendingKind;
      for (const key of [pendingCheckpoint, checklistApproved ? 'checklist-plan-approved' : null, state?.status === 'needs_clarification' ? 'clarification' : null,
        continuedVerification ? 'verification-continued' : null,
        state?.status === 'stop_requested' ? 'stop-requested' : null,
        run?.stages.find(item => item.id === 'spec')?.status === 'running' ? `spec-${run.specificationHistory?.at(-1)?.requestState ?? 'starting'}` : null]) {
        if (key && !checkpoints.has(key)) checkpoints.set(key, structuredClone(project));
      }
      if (pauseVerification && state?.status === 'running' && state.stage === 'verification' && state.proposalId
        && !state.pendingDispatch && !checkpoints.has('first-verification-stage')) {
        checkpoints.set('first-verification-stage', structuredClone(project));
      }
      if (slowPlanningIntent && !delayedIntent && run?.[`${slowPlanningIntent}History`]?.at(-1)?.requestState === 'dispatch_intent') {
        delayedIntent = true;
        return delay(200).then(() => save(project));
      }
      return save(project);
    };
    verification = wrapVerificationService(await openVerification());
    app = await createApp({ store, executionService: null, sourceChangeService: null, verificationPlanningService: verification, teamEnabled,
    ...(slowPlanningIntent ? { [`${slowPlanningIntent}TimeoutMs`]: 40 } : {}), ...(engineeringMaxCalls === undefined ? {} : { engineeringMaxCalls }),
    plannedExecutionService, ...(downloadArchive ? { automaticArchiveSealing: true } : {}), stepDelayMs: 0, specificationMeetingModelFetch: async (_url, init) => {
      assert.ok(meeting, 'an unexpected specification meeting may not use a live provider');
      const input = JSON.parse(JSON.parse(init.body).messages[1].content);
      return modelResponse(await meeting(input));
    }, agentEnvironment: {
      LLM_BASE_URL: config.baseUrl, LLM_MODEL: config.model, LLM_API_KEY: config.apiKey, ...environment,
    }, planner: { ...planner, getModelConfig: () => ({ configured: true, model: config.model }),
      analyzeWithModel: (text, name, options) => {
        calls.spec++;
        const draft = clarify && calls.spec === 1 ? { ...spec, requirements: [], questions: [question], clarificationRequired: true } : specFixture;
        if (clarify && calls.spec === 2) assert.ok(text.includes(answer));
        return planner.analyzeWithModel(text, name, { ...options, config, fetchImpl: async () => {
          if (specificationGate) await specificationGate;
          return modelResponse(draft);
        } });
      },
      createEngineeringModel: () => createEngineeringModel({ config, fetchImpl: async (_url, request) => {
        calls.engineering++;
        return modelResponse(typeof engineeringFixture === 'function' ? engineeringFixture(calls.engineering, JSON.parse(request.body)) : engineeringFixture);
      } }),
    },
    });
    if (engineeringRepairDiagnostic) app.orchestrator.automaticEngineeringRepairIssue = engineeringRepairDiagnostic;
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${app.server.address().port}`;
  }
  await open();
  let defaultCookie;
  async function request(route, body, headers, method = 'POST') {
    const authHeaders = { ...(defaultCookie ? { cookie: defaultCookie } : {}), ...headers };
    const response = await fetch(origin + route, body === undefined ? { headers: authHeaders } : {
      method, headers: { 'content-type': 'application/json', ...authHeaders }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  let teamOwnerId;
  if (teamEnabled) {
    const owner = await request('/api/team/setup', { name: 'owner', password: 'fixture-owner-password' });
    assert.equal(owner.status, 201, JSON.stringify(owner.body));
    defaultCookie = owner.cookie;
    teamOwnerId = owner.body.user.id;
  }
  const created = await request('/api/projects', { name: '资源项目', filename: 'r.md', content: projectSource });
  assert.equal(created.status, 201);
  const runsRoute = `/api/projects/${created.body.project.id}/runs`;
  return { request, runsRoute, calls, executions, checkpoints, retryAdvice, retryRestorations, teamOwnerId, useCookie: cookie => { defaultCookie = cookie; },
    persistedRun: runId => store.getPersistedRunSnapshot(created.body.project.id, runId),
    verificationActivity(runId) {
      const db = new DatabaseSync(path.join(directory, 'verification-planning', 'verification.sqlite'), { readOnly: true });
      try {
        return db.prepare('SELECT id,active FROM proposals WHERE run_id=? ORDER BY attempt').all(runId).map(row => [row.id, row.active]);
      } finally { db.close(); }
    }, async restart({ checkpoint, environment, afterClose } = {}) {
    await app.close();
    app = null;
    if (checkpoint) {
      const snapshot = checkpoints.get(checkpoint);
      assert.ok(snapshot, `缺少 ${checkpoint} 停点`);
      await writeFile(path.join(directory, `${snapshot.id}.json`), JSON.stringify(snapshot), 'utf8');
    }
    if (afterClose) await afterClose(directory);
    pauseVerification = false;
    await open(environment);
    allowDevelopment = true;
  }, async start(input = consent) {
    const creation = await request(runsRoute, input);
    assert.equal(creation.status, 201, JSON.stringify(creation.body));
    const { id } = creation.body.run, route = `${runsRoute}/${id}`;
    return { id, route, async status() {
      const response = await request(`${route}/automatic-delivery`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    } };
  } };
}

function acceptedArchiveFixture(row, draft) {
  const binding = Object.fromEntries(['projectId', 'runId', 'specRevision', 'planRevision'].map(name => [name, row.binding[name]]));
  Object.assign(binding, { candidateCommit: row.candidateCommit, manifestHash: draft.manifestHash });
  return { filename: `${row.id}.zip`, contentType: 'application/zip',
    buffer: createZip([{ name: 'delivery/manifest.json', content: JSON.stringify({ version: 1, binding, files: [] }) }]) };
}

test('automatic delivery seals before completion and retries the accepted archive after restart', async t => {
  const releaseFirstDownload = Promise.withResolvers();
  let downloads = 0;
  const f = await fixture(t, { async downloadArchive(row, draft) {
    downloads++;
    if (downloads === 1) {
      await releaseFirstDownload.promise;
      throw new HttpError(409, '本轮模拟封包故障。');
    }
    return acceptedArchiveFixture(row, draft);
  } });
  const delivery = await f.start();
  const coding = await waitFor(delivery.status, state => state.stage === 'coding' && state.executionId, '开发执行');
  const row = f.executions.get(delivery.id);
  const candidateCommit = 'a'.repeat(40);
  Object.assign(row, { status: 'accepted', accepted: true, active: false, candidateCommit, actions: { canDownload: true } });
  try {
    const sealing = await waitFor(delivery.status, state => state.stage === 'delivery' && downloads === 1, '封包开始');
    assert.equal(sealing.status, 'running');
    assert.equal(sealing.downloadAvailable, false);
    assert.equal((await f.request(`${delivery.route}/development-executions/${row.id}/delivery-manifest`)).status, 409);
  } finally { releaseFirstDownload.resolve(); }
  const failed = await waitFor(delivery.status, state => state.recovery?.action === 'delivery', '封包检查点');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.archiveStatus, 'failed');
  assert.equal(failed.downloadAvailable, false);
  assert.equal(failed.recovery.requiresModelApproval, false);
  assert.equal(Object.hasOwn(failed, 'archiveCheckpoint'), false);
  await f.restart();
  assert.equal((await delivery.status()).recovery.revision, failed.recovery.revision);

  const retryRoute = `${delivery.route}/automatic-delivery/retry-from-failure`;
  const claim = { revision: failed.recovery.revision, modelUsageConfirmed: false };
  row.candidateCommit = 'b'.repeat(40);
  assert.equal((await f.request(retryRoute, claim)).status, 409);
  row.candidateCommit = candidateCommit;
  assert.equal((await f.request(retryRoute, claim)).status, 202);
  const completed = await waitFor(delivery.status, state => state.status === 'completed', '同版本封包完成');
  assert.equal(completed.downloadAvailable, true);
  assert.equal(completed.candidateCommit, candidateCommit);
  assert.equal(completed.executionId, coding.executionId);
  assert.equal(completed.proposalId, coding.proposalId);
  assert.deepEqual(completed.usageByStage, failed.usageByStage);
  assert.equal((await f.request(retryRoute, claim)).status, 409);
  assert.equal((await f.request(`${delivery.route}/development-executions/${row.id}/delivery-manifest`)).status, 200);
  assert.equal(downloads, 2);
  assert.equal(f.calls.start, 1);
  assert.equal(f.calls.verification, 1);
});

test('late acceptance in a sealing-enabled run offers delivery recovery without new development', async t => {
  const f = await fixture(t, { allowSameDevelopmentRetry: true, downloadArchive: acceptedArchiveFixture });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '开发执行');
  const row = f.executions.get(delivery.id);
  Object.assign(row, { status: 'reconciliation_required' });
  await waitFor(delivery.status, state => state.status === 'interrupted', '开发待核对');
  const candidateCommit = 'c'.repeat(40);
  Object.assign(row, { status: 'accepted', accepted: true, active: false, candidateCommit, actions: { canDownload: true } });
  const late = await waitFor(delivery.status, state => state.recovery?.action === 'delivery', '接受结果进入封包恢复');
  assert.equal(late.downloadAvailable, false);
  assert.equal(late.retryDevelopment, undefined);
  assert.equal((await f.request(`${delivery.route}/development-executions/${row.id}/delivery-manifest`)).status, 409);
  const retryRoute = `${delivery.route}/automatic-delivery/retry-from-failure`;
  assert.equal((await f.request(retryRoute, { revision: late.recovery.revision, modelUsageConfirmed: false })).status, 202);
  const completed = await waitFor(delivery.status, state => state.status === 'completed', '补封同一候选');
  assert.equal(completed.executionId, started.executionId);
  assert.equal(completed.candidateCommit, candidateCommit);
  assert.equal(f.calls.start, 1);
});

test('automatic delivery keeps observing the active same-version Worker and seals its result without another dispatch', async t => {
  const f = await fixture(t, { allowSameDevelopmentRetry: true, downloadArchive: acceptedArchiveFixture });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '开发执行');
  const row = f.executions.get(delivery.id);
  Object.assign(row, { status: 'reconciliation_required', executionEngine: 'persistent_worker', current: true, createdAt: new Date().toISOString() });
  const checking = await waitFor(delivery.status, state => state.message?.includes('正在核对原 Worker'), '继续观察原 Worker');
  assert.equal(checking.status, 'running');
  assert.equal(checking.executionId, started.executionId);
  assert.equal(checking.downloadAvailable, false);
  assert.equal(f.calls.start, 1);
  const candidateCommit = 'd'.repeat(40);
  Object.assign(row, { status: 'accepted', accepted: true, active: false, candidateCommit, actions: { canDownload: true } });
  const delivered = await waitFor(delivery.status, state => state.status === 'completed', '原候选直接完成封包');
  assert.equal(delivered.executionId, started.executionId);
  assert.equal(delivered.candidateCommit, candidateCommit);
  assert.equal(delivered.downloadAvailable, true);
  assert.equal(f.calls.start, 1);
});

const reviewedConsent = { ...consent, specificationReview: 'required' };
const specificAcceptance = '成员打开资源列表后可看到资源编号。';
const reviewPass = input => ({ evidence: '检查当前版本及相关条款', findings: [],
  resolutions: input.obligations.map(item => ({ id: item.id, resolved: true, evidence: '当前验收条款已补齐' })) });
const meetingProposal = input => ({ issues: [], reservations: [], rules: input.requirements.map(item => ({
  requirementId: item.id, rule: item.description, exception: '未满足前置条件时提示失败', observable: item.acceptance,
})) });
const baselineFinding = {
  requirementId: 'R-001', location: '资源列表的验收条件', impact: '当前列表验收未写明可观察结果。',
  condition: '在当前条款补充打开列表后可观察的结果。', blocking: true,
};

test('proposal reviewers receive complete same-version peer acceptance instead of UI previews', async t => {
  const third = '重复打开列表，既有可观察结果保持不变。' + '没有预期外的状态变化。'.repeat(9);
  const acceptance = ['成员可查看资源列表', '空列表正常显示。', third];
  let peerChecks = 0, repairs = 0;
  const empty = resourceViewFixture([{ testId: 'resource-empty', role: 'status' }, { testId: 'resource-item', role: 'listitem' }], [
    browserStep('read-empty-copy', 'text', { testId: 'resource-empty', value: '暂无资源' }),
    browserStep('read-empty-before-reopen', 'count', { testId: 'resource-item', value: 0 }),
    browserStep('reopen-list', 'goto', { path: '/' }),
    browserStep('read-empty-after-reopen', 'count', { testId: 'resource-item', value: 0 }),
  ], [browserMapping('R-001-B2', ['open'], ['read-empty-copy']),
    browserMapping('R-001-B3', ['open'], ['read-empty-before-reopen']),
    browserMapping('R-001-B3', ['reopen-list'], ['read-empty-after-reopen'])]);
  const f = await fixture(t, { ...empty, specFixture: { ...spec, requirements: [{ ...spec.requirements[0], acceptance }] },
    meeting(input) {
      if (input.stage === 'repair') { repairs++; return { changes: [], basis: '当前已经有完整条款。' }; }
      if (!input.stage) return meetingProposal(input);
      if (input.stage === 'proposals' && input.proposalSeat === 'business:R-001' && input.role === 'independent') {
        const positions = input.artifact.discussion.topics.find(topic => topic.requirementId === 'R-001').positions;
        const peers = positions.filter(position => position.seat !== input.proposalSeat);
        assert.equal(peers.length, 5);
        for (const position of peers) {
          assert.equal(Object.hasOwn(position, 'observable'), false);
          assert.deepEqual(position.observableReference, { requirementId: 'R-001', field: 'acceptance', revision: contentRevision(acceptance) });
          const authoritative = input.currentRequirements.find(item => item.id === position.observableReference.requirementId);
          assert.deepEqual(authoritative[position.observableReference.field], acceptance);
        }
        peerChecks++;
      }
      return reviewPass(input);
    } });
  const delivery = await f.start(reviewedConsent);
  await waitFor(delivery.status, state => state.stage === 'coding' && state.executionId, '完整同版提案审查通过');
  const { body: { run } } = await f.request(delivery.route);
  assert.equal(peerChecks, 1);
  assert.equal(repairs, 0);
  assert.equal(run.specReview.rounds.length, 1);
  assert.deepEqual(run.spec.requirements[0].acceptance, acceptance);
  assert.equal(run.approvals.spec.meetingRevision, run.specReview.rounds[0].bundleRevision);
  assert.equal(run.specReview.rounds[0].confirmation.kind, 'authorized_automatic_confirmation_of_model_review');
});

test('reviewed automatic delivery repairs the blocked version, rechecks the original finding and continues to delivery', async t => {
  let repairs = 0, priorObligationChecked = false;
  const resourceNumber = resourceViewFixture([{ testId: 'resource-number', role: 'status' }], [
    browserStep('show-resource-number', 'text', { testId: 'resource-number', value: '资源编号：1' }),
  ], [browserMapping('R-001-B2', ['open'], ['show-resource-number'])]);
  const f = await fixture(t, { ...resourceNumber, meeting(input) {
    if (input.stage === 'repair') {
      repairs++;
      assert.equal(input.findings.length, 1);
      assert.deepEqual(input.findings[0].requirementIds, ['R-001']);
      return { changes: [{ requirementId: 'R-001', acceptance: ['成员可查看资源列表', specificAcceptance] }], basis: '补充原条款的可观察结果' };
    }
    if (!input.stage) return meetingProposal(input);
    if (input.stage === 'baseline' && !input.artifact.requirements[0].acceptance.includes(specificAcceptance)) {
      return { ...reviewPass(input), findings: [baselineFinding] };
    }
    if (input.stage === 'baseline' && input.obligations.length) {
      assert.equal(input.obligations[0].condition, baselineFinding.condition);
      assert.ok(input.artifact.requirements[0].acceptance.includes(specificAcceptance));
      priorObligationChecked = true;
    }
    return reviewPass(input);
  } });
  const delivery = await f.start(reviewedConsent);
  await waitFor(delivery.status, state => state.stage === 'coding' && state.executionId, '同版评审后进入开发');
  const { body: { run } } = await f.request(delivery.route);
  assert.equal(repairs, 1);
  assert.ok(priorObligationChecked);
  assert.equal(run.specVersion, 2);
  assert.equal(run.spec.requirements[0].sourceQuote, spec.requirements[0].sourceQuote);
  assert.deepEqual(run.spec.requirements.map(item => item.id), ['R-001']);
  const [first, second] = run.specReview.rounds;
  assert.equal(first.status, 'superseded');
  assert.equal(run.specReview.repairAttempts[0].newRevision, second.binding.specRevision);
  assert.equal(second.confirmation.kind, 'authorized_automatic_confirmation_of_model_review');
  assert.equal(run.approvals.spec.meetingRevision, second.bundleRevision);
  assert.ok((await delivery.status()).usageByStage.specification.confirmedCalls > 1);
  const execution = f.executions.get(delivery.id);
  Object.assign(execution, { active: false, status: 'completed', accepted: true, candidateCommit: 'a'.repeat(40), actions: { canDownload: true } });
  assert.equal((await waitFor(delivery.status, state => state.status === 'completed', '待交付候选')).downloadAvailable, true);
});

test('reviewer business decisions pause one run and keep automatic repair from changing permissions', async t => {
  let repairs = 0;
  const permissionQuestion = '审核者可以转交他人的资源吗？';
  const choices = ['审核者只能转交自己的资源', '审核者也可以转交他人的资源'];
  const transfer = resourceViewFixture([{ testId: 'transfer-own-resource', role: 'button' },
    { testId: 'transfer-other-resource', role: 'button' }, { testId: 'transfer-result', role: 'status' }], [
    browserStep('show-own-transfer', 'visible', { testId: 'transfer-own-resource', value: true }),
    browserStep('hide-other-transfer', 'visible', { testId: 'transfer-other-resource', value: false }),
    browserStep('request-own-transfer', 'click', { testId: 'transfer-own-resource' }),
    browserStep('show-successful-transfer', 'text', { testId: 'transfer-result', value: '资源已转交' }),
  ], [browserMapping('R-001-B2', ['open'], ['show-own-transfer', 'hide-other-transfer']),
    browserMapping('R-001-B2', ['request-own-transfer'], ['show-successful-transfer'])]);
  const f = await fixture(t, { ...transfer, meeting(input) {
    if (input.stage === 'repair') { repairs++; throw new Error('business scope is not repairable'); }
    if (!input.stage) return meetingProposal(input);
    if (input.stage === 'baseline' && !input.artifact.confirmedAnswers.length) {
      return { ...reviewPass(input), findings: [{ ...baselineFinding, kind: 'human_decision', sourceQuote: source, question: permissionQuestion, options: choices }] };
    }
    return reviewPass(input);
  } });
  const delivery = await f.start(reviewedConsent);
  await waitFor(delivery.status, state => state.status === 'needs_clarification', '等待关键业务裁决');
  const { body: { run } } = await f.request(delivery.route);
  assert.equal(run.planningIssue.kind, 'specification_meeting');
  assert.equal(run.planningIssue.qa.length, 1);
  assert.match(run.planningIssue.qa[0].question, new RegExp(permissionQuestion.replace('？', '')));
  assert.equal(f.calls.engineering, 0);
  assert.equal((await f.request(delivery.route + '/action', { action: 'approve_spec', revision: run.specRevision })).status, 409);
  const saved = await f.request(delivery.route + '/action', { action: 'answer_planning_issue', issueId: run.planningIssue.id,
    answers: { [run.planningIssue.qa[0].id]: choices[0] }, continue: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  await waitFor(delivery.status, state => state.stage === 'coding' && state.executionId, '裁决后自动重审并继续');
  assert.equal(repairs, 0);
});

test('no safe specification patch stops with the existing review intact and uses only one repair request', async t => {
  let repairs = 0;
  const f = await fixture(t, { meeting(input) {
    if (input.stage === 'repair') { repairs++; return { changes: [], basis: '条件需要业务确认。' }; }
    return { ...reviewPass(input), findings: [baselineFinding] };
  } });
  const delivery = await f.start(reviewedConsent);
  const status = await waitFor(delivery.status, state => state.status === 'failed', '安全返工停止');
  assert.match(status.message, /安全/);
  const { body: { run } } = await f.request(delivery.route);
  assert.equal(repairs, 1);
  assert.equal(run.specVersion, 1);
  assert.equal(run.specReview.rounds[0].status, 'blocked');
  assert.equal(run.approvals.spec, null);
  assert.equal(f.calls.engineering, 0);
  const revised = structuredClone(run.spec);
  revised.requirements[0].acceptance.push(specificAcceptance);
  const response = await f.request(delivery.route + '/action', { action: 'revise_spec', revision: run.specRevision, spec: revised });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const restart = await f.request(delivery.route + '/action', {
    action: 'start_spec_meeting', revision: response.body.run.specRevision, scenario: 'model_review',
  });
  assert.equal(restart.status, 200, JSON.stringify(restart.body));
  assert.equal(restart.body.run.specReview.rounds.length, 2);
});

test('reviewed automation corrects a settled invalid repair response without applying it', async t => {
  let repairs = 0;
  const f = await fixture(t, { meeting(input) {
    if (input.stage === 'repair') {
      if (++repairs === 1) return { changes: [{ requirementId: 'R-001', title: '未授权改标题' }], basis: '不合法的回复' };
      assert.match(input.retryFeedback, /格式或条款范围/);
      return { changes: [], basis: '需要核对业务规则。' };
    }
    return { ...reviewPass(input), findings: [baselineFinding] };
  } });
  const delivery = await f.start(reviewedConsent);
  await waitFor(delivery.status, state => state.status === 'failed', '自动修订后需要手动核对');
  const { body: { run } } = await f.request(delivery.route);
  assert.equal(repairs, 2);
  assert.equal(run.specVersion, 1);
  assert.equal(run.spec.requirements[0].title, spec.requirements[0].title);
  assert.deepEqual(run.specReview.repairAttempts.map(item => item.status), ['failed', 'no_change']);
});

test('reviewed automation preserves three successive failed rework versions and exhausts the repair budget', async t => {
  let repairs = 0;
  const f = await fixture(t, { meeting(input) {
    if (input.stage === 'repair') return { basis: '逐版检查不同表现形式。', changes: [
      { requirementId: 'R-001', acceptance: [...spec.requirements[0].acceptance, `尝试 ${++repairs} 的结果。`] },
    ] };
    return { ...reviewPass(input), findings: [baselineFinding],
      resolutions: input.obligations.map(item => ({ id: item.id, resolved: false, evidence: '原验收观察条件仍缺失。' })) };
  } });
  const delivery = await f.start(reviewedConsent);
  const status = await waitFor(delivery.status, state => state.status === 'failed', '返工额度已用完');
  assert.match(status.message, /次数已用尽/);
  const { body: { run } } = await f.request(delivery.route);
  assert.equal(repairs, 3);
  assert.equal(run.specVersion, 4);
  assert.equal(run.specReview.rounds.length, 4);
  assert.equal(run.specReview.rounds.at(-1).status, 'blocked');
  assert.equal(run.approvals.spec, null);
  assert.equal(f.calls.engineering, 0);
});

test('a stop during reviewed automation settles received usage and prevents new meeting calls', async t => {
  let release, entered = false, calls = 0;
  const pendingReview = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { async meeting(input) {
    calls++;
    entered = true;
    await pendingReview;
    return reviewPass(input);
  } });
  try {
    const delivery = await f.start(reviewedConsent);
    await waitFor(() => entered, Boolean, '评审模型已开始');
    const response = await f.request(delivery.route + '/automatic-delivery/stop', {});
    assert.equal(response.status, 202);
    release();
    const status = await waitFor(delivery.status, state => state.status === 'stopped', '评审节点已停止');
    assert.equal(calls, 1);
    assert.equal(status.usageByStage.specification.totalModelCalls, 2);
    assert.equal(status.usageUncertain, undefined);
    const { body: { run } } = await f.request(delivery.route);
    assert.equal(run.approvals.spec, null);
    assert.equal(f.calls.engineering, 0);
  } finally { release(); }
});

test('a specification meeting transport error retains unknown usage and is not resent', async t => {
  let calls = 0;
  const f = await fixture(t, { meeting() { calls++; throw new Error('simulated connection failure'); } });
  const delivery = await f.start(reviewedConsent);
  const status = await waitFor(delivery.status, state => state.status === 'interrupted', '评审回执待核对');
  assert.equal(calls, 1);
  assert.equal(status.usageUncertain, true);
  assert.equal(status.usageByStage.specification.totalModelCalls, null);
  assert.equal(f.calls.engineering, 0);
});

test('a completed same-version review releases an interrupted original authorization after restart', async t => {
  let baselineCalls = 0;
  const f = await fixture(t, { meeting(input) {
    if (!input.stage) return meetingProposal(input);
    if (input.stage === 'baseline' && ++baselineCalls === 1) throw new Error('past transport uncertainty');
    return reviewPass(input);
  } });
  const delivery = await f.start(reviewedConsent);
  await waitFor(delivery.status, state => state.status === 'interrupted', 'first review response interrupted');
  const { body: { run: blocked } } = await f.request(delivery.route);
  const { id: roundId } = blocked.specReview.rounds[0];
  const advanced = await f.request(delivery.route + '/action', { action: 'advance_spec_meeting', roundId, revision: blocked.specRevision });
  assert.equal(advanced.status, 200, JSON.stringify(advanced.body));
  assert.equal(advanced.body.run.specReview.rounds[0].nodes[0].status, 'passed');
  await f.restart();
  const recovered = await waitFor(delivery.status, state => state.stage === 'coding' && state.executionId, 'approved original review resumes');
  const { body: { run: final } } = await f.request(delivery.route);
  assert.equal(baselineCalls, 2);
  assert.equal(f.calls.spec, 1);
  assert.equal(final.specRevision, blocked.specRevision);
  assert.equal(final.specReview.rounds.length, 1);
  assert.equal(final.specReview.rounds[0].id, roundId);
  assert.equal(final.specReview.rounds[0].confirmation.kind, 'authorized_automatic_confirmation_of_model_review');
  assert.equal(recovered.usageUncertain, true);
  assert.equal(recovered.usageByStage.specification.uncertainRequests, 1);
});

test('restart rechecks changed stage definitions after a structured rejection using original authorization', async t => {
  let checklistCalls = 0, reviewedOriginal = false;
  const f = await fixture(t, { meeting(input) {
    if (!input.stage) return meetingProposal(input);
    if (input.stage === 'checklist') {
      if (++checklistCalls === 1) return { ...reviewPass(input), findings: [{ stageId: 'delivery', definitionField: 'blockingPolicy',
        blocking: true, location: '交付放行条件', impact: '旧版放行条件缺少阻塞判据', condition: '核对平台确定的放行条件' }] };
      if (input.obligations.length) reviewedOriginal = true;
    }
    return reviewPass(input);
  } });
  const delivery = await f.start(reviewedConsent);
  await waitFor(delivery.status, state => state.status === 'failed' && state.stage === 'spec', 'typed checklist rejected');
  const { body: { run: blocked } } = await f.request(delivery.route);
  const auth = f.persistedRun(delivery.id).automaticDelivery.authorizationId;
  assert.ok(auth);
  await f.restart({ afterClose: async directory => {
    const filename = path.join(directory, `${blocked.projectId}.json`);
    const project = JSON.parse(await readFile(filename, 'utf8'));
    const run = project.runs.find(item => item.id === delivery.id), round = run.specReview.rounds[0];
    assert.ok(run.automaticDelivery.authorizationId);
    const node = round.nodes.find(item => item.id === 'checklist');
    const last = node.attempts.at(-1), legacy = '旧交付放行条件。';
    for (const stages of [node.artifact.checklist, round.checklist]) stages.find(item => item.id === 'delivery').blockingPolicy = legacy;
    node.selfTest.artifactRevision = contentRevision(node.artifact);
    last.selfTest.artifactRevision = node.selfTest.artifactRevision;
    last.checklistFieldRevisions.delivery.blockingPolicy = contentRevision(legacy);
    await writeFile(filename, JSON.stringify(project), 'utf8');
  } });
  await waitFor(delivery.status, state => state.stage === 'coding' && state.executionId, 'corrected stage definition resumes');
  const { body: { run } } = await f.request(delivery.route);
  assert.equal(f.calls.spec, 1);
  assert.equal(run.specRevision, blocked.specRevision);
  assert.equal(run.specReview.rounds[0].id, blocked.specReview.rounds[0].id);
  assert.equal(run.specReview.rounds[0].nodes.find(item => item.id === 'checklist').attempts.length, 2);
  assert.equal(f.persistedRun(delivery.id).automaticDelivery.authorizationId, auth);
  assert.equal(reviewedOriginal, true);
});

test('automatic checklist repair groups frozen reviewer findings and applies additive definitions before rechecking', async t => {
  const additions = { inputs: '接收资源列表验收断言的任务记录及其版本。', requiredEvidence: '记录与源码包绑定的资源列表网页验证结果。' };
  let repaired = false, checklistCalls = 0;
  const f = await fixture(t, { meeting(input) {
    if (!input.stage) return meetingProposal(input);
    if (input.stage === 'checklist_repair') {
      assert.equal(repaired, false);
      assert.deepEqual(new Set(input.findings.map(item => item.definitionField)), new Set(Object.keys(additions)));
      const initialCalls = checklistCalls;
      assert.ok(initialCalls > 2, 'independent reviewers all read the original frozen checklist');
      repaired = true;
      return { amendments: input.findings.map(finding => ({ findingId: finding.id, requirementIds: ['R-001'],
        sourceQuote: spec.requirements[0].sourceQuote, addition: additions[finding.definitionField] })) };
    }
    if (input.stage === 'checklist') {
      checklistCalls++;
      const role = input.role, field = role === 'architect' ? 'inputs' : role === 'pm' ? 'requiredEvidence' : null;
      if (!repaired && field) return { ...reviewPass(input), findings: [{ stageId: field === 'inputs' ? 'integration' : 'delivery',
        definitionField: field, blocking: true, location: '资源列表交付验证', impact: '资源列表检查缺少版本证据',
        condition: additions[field] }] };
    }
    return reviewPass(input);
  } });
  const delivery = await f.start(reviewedConsent);
  await waitFor(delivery.status, state => state.stage === 'coding' && state.executionId, 'scoped checklist amendment was independently accepted');
  const persisted = f.persistedRun(delivery.id), round = persisted.specReview.rounds[0];
  assert.equal(f.calls.spec, 1);
  assert.equal(round.checklistRepairAttempts[0].status, 'revised');
  assert.equal(round.nodes.find(node => node.id === 'checklist').attempts.length, 2);
  assert.equal(round.confirmation.kind, 'authorized_automatic_confirmation_of_model_review');
});

test('restart replaces the exact disputed checklist check after a legacy no-change repair under the original authorization', async t => {
  let reviewCheck, repairCalls = 0, restarted = false, sawRecheck = false;
  const replacement = '打开资源列表后核对成员看到的资源编号，并记录该检查的实际结果。';
  const f = await fixture(t, { meeting(input) {
    if (!input.stage) return meetingProposal(input);
    if (input.stage === 'checklist_repair') {
      repairCalls++;
      const [finding] = input.findings;
      assert.equal(input.findings.length, 1);
      if (!restarted) return { amendments: [], unresolvedFindings: [{ findingId: finding.id, reason: '原协议只允许追加说明。' }] };
      return { amendments: [{ findingIds: [finding.id], requirementId: 'R-001', checkDefinitionId: reviewCheck,
        sourceQuote: spec.requirements[0].sourceQuote, replacement }], unresolvedFindings: [] };
    }
    if (input.stage === 'checklist' && input.role === 'architect') {
      const rule = input.artifact.checklist.find(item => item.id === 'delivery').rules.find(item => item.requirementId === 'R-001');
      reviewCheck = rule.checkDefinitionIds[0];
      if (!rule.reviewFocus.includes(replacement)) return { ...reviewPass(input), findings: [{ stageId: 'delivery', definitionField: 'rules',
        blocking: true, location: `交付规则 ${reviewCheck}`, impact: '同一检查的判据相互冲突。', condition: `统一 ${reviewCheck} 的结果判据。` }] };
      sawRecheck = input.obligations.some(item => item.location.includes(reviewCheck));
    }
    return reviewPass(input);
  } });
  const delivery = await f.start(reviewedConsent);
  await waitFor(delivery.status, state => state.status === 'failed' && state.stage === 'spec', '旧清单停点');
  const before = f.persistedRun(delivery.id), auth = before.automaticDelivery.authorizationId;
  const originalRound = before.specReview.rounds[0];
  assert.equal(originalRound.checklistRepairAttempts[0].unresolvedFindings[0].reason, '原协议只允许追加说明。');
  await f.restart({ afterClose: async directory => {
    const filename = path.join(directory, `${before.projectId}.json`);
    const project = JSON.parse(await readFile(filename, 'utf8'));
    const round = project.runs.find(item => item.id === delivery.id).specReview.rounds[0];
    delete round.checklistRepairAttempts[0].repairProtocol;
    await writeFile(filename, JSON.stringify(project), 'utf8');
    restarted = true;
  } });
  await waitFor(delivery.status, state => state.stage === 'coding' && state.executionId, '原授权定点修订及复审');
  const after = f.persistedRun(delivery.id), round = after.specReview.rounds[0];
  assert.equal(sawRecheck, true);
  assert.equal(repairCalls, 2);
  assert.equal(f.calls.spec, 1);
  assert.equal(after.automaticDelivery.authorizationId, auth);
  assert.equal(after.specRevision, before.specRevision);
  assert.equal(round.id, originalRound.id);
  assert.equal(round.checklistRepairAttempts[0].status, 'no_change');
  assert.equal(round.checklistRepairAttempts[1].status, 'revised');
  assert.equal(round.checklistRepairAttempts[1].amendmentCount, 1);
  assert.equal(round.checklistAmendments[0].checkDefinitionId, reviewCheck);
  assert.equal(round.confirmation.kind, 'authorized_automatic_confirmation_of_model_review');
});

test('stopping at clarification is idempotent and survives reopening without spending additional model calls', async t => {
  const f = await fixture(t, { clarify: true });
  const delivery = await f.start();
  const awaiting = await waitFor(delivery.status, state => state.status === 'needs_clarification', '等待业务澄清');
  assert.equal(awaiting.canRequestStop, true);
  const stopRoute = `${delivery.route}/automatic-delivery/stop`;
  assert.equal((await f.request(stopRoute, { runId: delivery.id })).status, 400);
  assert.equal((await f.request(stopRoute, {}, { origin: 'https://outside.invalid' })).status, 403);
  const [requested, duplicate] = await Promise.all([f.request(stopRoute, {}), f.request(stopRoute, {})]);
  assert.equal(requested.status, 202);
  assert.equal(duplicate.status, 202);
  assert.ok(['stop_requested', 'stopped'].includes(requested.body.status));
  assert.equal(requested.body.stopRequestedAt, duplicate.body.stopRequestedAt);
  const stopped = await waitFor(delivery.status, state => state.status === 'stopped', '自动推进结束');
  assert.equal(stopped.canRequestStop, false);
  assert.equal(stopped.downloadAvailable, false);
  assert.equal(stopped.usageByStage.specification.totalModelCalls, 1);
  const { body: { run } } = await f.request(delivery.route);
  assert.equal(run.status, 'awaiting_spec');
  assert.deepEqual(run.approvals, { spec: null, plan: null });
  assert.deepEqual(f.calls, { spec: 1, engineering: 0, verification: 0, start: 0 });

  await f.restart({ checkpoint: 'stop-requested' });
  const restored = await waitFor(delivery.status, state => state.status === 'stopped', '重启恢复停止申请');
  assert.equal(restored.stopRequestedAt, requested.body.stopRequestedAt);
  const repeated = await f.request(stopRoute, {});
  assert.equal(repeated.status, 202);
  assert.equal(repeated.body.stopRequestedAt, restored.stopRequestedAt);
  assert.deepEqual(f.calls, { spec: 1, engineering: 0, verification: 0, start: 0 });
});

test('stopping during specification lets its receipt settle and prevents the next engineering request', async t => {
  let releaseSpecification;
  const specificationGate = new Promise(resolve => { releaseSpecification = resolve; });
  const f = await fixture(t, { specificationGate });
  try {
    const delivery = await f.start();
    await waitFor(delivery.status, state => state.stage === 'spec' && f.calls.spec === 1, '规格模型请求');
    const stop = await f.request(`${delivery.route}/automatic-delivery/stop`, {});
    assert.equal(stop.status, 202);
    assert.equal(stop.body.status, 'stop_requested');
    assert.equal(stop.body.usageByStage.specification.totalModelCalls, null);

    releaseSpecification();
    const stopped = await waitFor(delivery.status, state => state.status === 'stopped', '规格请求收尾后的停止');
    assert.equal(stopped.usageByStage.specification.totalModelCalls, 1);
    assert.equal(stopped.usageByStage.specification.usage.outputTokens, usage.outputTokens);
    const { body: { run } } = await f.request(delivery.route);
    assert.equal(run.status, 'awaiting_spec');
    assert.equal(run.approvals.spec, null);
    assert.deepEqual(f.calls, { spec: 1, engineering: 0, verification: 0, start: 0 });
  } finally {
    releaseSpecification();
  }
});

test('a stopped verification keeps its proposal and usage and resumes only when explicitly reauthorized', async t => {
  let releaseVerification;
  const verificationGate = new Promise(resolve => { releaseVerification = resolve; });
  const f = await fixture(t, { verificationGate });
  try {
    const delivery = await f.start();
    const underway = await waitFor(delivery.status, state => state.stage === 'verification' && state.proposalId && f.calls.verification === 1, '已派发清单');
    assert.equal(underway.canRequestStop, true);
    const stop = await f.request(`${delivery.route}/automatic-delivery/stop`, {});
    assert.equal(stop.status, 202);
    assert.equal(stop.body.status, 'stop_requested');
    assert.equal(stop.body.proposalId, underway.proposalId);
    assert.equal(stop.body.usageByStage.verification.totalModelCalls, null);
    assert.equal((await delivery.status()).status, 'stop_requested');

    releaseVerification();
    const stopped = await waitFor(delivery.status, state => state.status === 'stopped', '收尾清单后的停止');
    assert.equal(stopped.proposalId, underway.proposalId);
    assert.equal(stopped.usageByStage.verification.totalModelCalls, 1);
    assert.equal(stopped.usageByStage.verification.usage.inputTokens, usage.inputTokens);
    const saved = await f.request(`${delivery.route}/verification-plans`);
    const proposal = saved.body.proposals.find(row => row.id === underway.proposalId);
    assert.ok(proposal);
    assert.equal(proposal.approved, false);
    assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 0 });
    assert.equal(stopped.retryVerification?.mode, 'saved');
    const resumed = await f.request(`${delivery.route}/automatic-delivery/retry-verification`, {
      modelUsageConfirmed: true, planRevision: proposal.binding.planRevision, updatedAt: stopped.updatedAt,
    });
    assert.equal(resumed.status, 202);
    const development = await waitFor(delivery.status, state => state.executionId, '继续同版清单后的开发');
    assert.equal(development.proposalId, proposal.id);
    assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });
  } finally {
    releaseVerification();
  }
});

test('automatic stop never controls an admitted development worker', async t => {
  const f = await fixture(t);
  const delivery = await f.start();
  const working = await waitFor(delivery.status, state => state.executionId, '开发已启动');
  assert.equal(working.canRequestStop, false);
  const stop = await f.request(`${delivery.route}/automatic-delivery/stop`, {});
  assert.equal(stop.status, 409);
  const latest = await delivery.status();
  assert.equal(latest.executionId, working.executionId);
  assert.equal(latest.stopRequestedAt, undefined);
  assert.equal(f.executions.get(delivery.id).status, 'generating');
});

test('project reviewers cannot stop automatic delivery or receive the stop capability', async t => {
  const f = await fixture(t, { clarify: true, teamEnabled: true });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.status === 'needs_clarification', '团队等待澄清');
  const credentials = { name: 'reviewer', password: 'fixture-reviewer-password' };
  assert.equal((await f.request('/api/team/members', { ...credentials, role: 'reviewer' })).status, 201);
  const session = await f.request('/api/team/login', credentials);
  assert.equal(session.status, 200);
  const headers = { cookie: session.cookie };
  const automaticRoute = `${delivery.route}/automatic-delivery`;
  assert.equal((await f.request(automaticRoute, undefined, headers)).body.canRequestStop, false);
  assert.equal((await f.request(`${automaticRoute}/stop`, {}, headers)).status, 403);
  assert.equal((await delivery.status()).status, 'needs_clarification');
  assert.equal((await f.request(`${automaticRoute}/stop`, {})).status, 202);
});

for (const stage of ['specification', 'engineering']) {
  test(`${stage} timeout while dispatch intent is saving remains a known unsent request`, async t => {
    const f = await fixture(t, { slowPlanningIntent: stage });
    const delivery = await f.start();
    await waitFor(delivery.status, state => state.status === 'failed', '派发前时限耗尽');
    const { body: { run } } = await f.request(delivery.route);
    const attempt = run[`${stage}History`].at(-1);
    assert.equal(attempt.code, 'model_timeout');
    assert.equal(attempt.requestState, 'not_started');
    assert.deepEqual(attempt.transport, { version: 1, dispatched: false, responseComplete: false });
    assert.deepEqual(f.calls, { spec: stage === 'specification' ? 0 : 1, engineering: 0, verification: 0, start: 0 });
  });
}

test('reopening the workbench keeps clarification on the original run and original authorization', async t => {
  const f = await fixture(t, { clarify: true });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.status === 'needs_clarification', '初次澄清');
  await f.restart();
  await waitFor(delivery.status, state => state.status === 'needs_clarification', '重启后澄清');
  assert.deepEqual(f.calls, { spec: 1, engineering: 0, verification: 0, start: 0 });
  const view = await f.request(delivery.route);
  const { id: issueId, qa } = view.body.run.planningIssue;
  const result = await f.request(`${delivery.route}/action`, { action: 'answer_planning_issue', issueId, continue: true, answers: { [qa[0].id]: answer } });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.run.id, delivery.id);
  await waitFor(delivery.status, state => !!state.executionId, '同运行继续开发');
  assert.deepEqual(f.calls, { spec: 2, engineering: 1, verification: 1, start: 1 });
});

test('reopening after a complete specification receipt revalidates it without another specification request', async t => {
  const f = await fixture(t, { allowDevelopment: false });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.status === 'failed', '夹具完成前置流程');
  assert.ok(f.checkpoints.has('spec-settled'));
  await f.restart({ checkpoint: 'spec-settled' });
  const observed = await waitFor(async () => (await f.request(delivery.route)).body.run, state => state.specificationRevalidations?.length === 1, '重验规格回执');
  assert.equal(observed.id, delivery.id);
  assert.equal(observed.specificationCalls, 1);
  assert.equal(f.calls.spec, 1);
});

test('a planning dispatch with no durable outcome keeps usage unconfirmed after restart', async t => {
  const f = await fixture(t, { clarify: true });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.status === 'needs_clarification', '规格调用落盘');
  await f.restart({ checkpoint: 'spec-dispatch_intent' });
  const state = await waitFor(delivery.status, value => value.status === 'interrupted', '规划请求待核对');
  assert.equal(state.usageUncertain, true);
  assert.match(state.message, /用量.*未知/u);
  assert.deepEqual(f.calls, { spec: 1, engineering: 0, verification: 0, start: 0 });
});

test('restart does not reuse automatic spending authorization when the effective model configuration changes', async t => {
  const f = await fixture(t, { clarify: true });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.status === 'needs_clarification', '原配置等待澄清');
  await f.restart({ environment: { LLM_API_KEY: 'different-fixture-key' } });
  const stopped = await waitFor(delivery.status, state => state.status === 'interrupted', '原用量授权失效');
  assert.match(stopped.message, /授权.*设置/u);
  const { body } = await f.request(delivery.route);
  assert.doesNotMatch(JSON.stringify(body), /settingsFingerprint|fixture-automatic-delivery-key|different-fixture-key/u);
  assert.deepEqual(f.calls, { spec: 1, engineering: 0, verification: 0, start: 0 });
});

test('team authorization is recovered privately and can no longer resume after the original owner is revoked', async t => {
  const f = await fixture(t, { clarify: true, teamEnabled: true });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.status === 'needs_clarification', '团队首次澄清');
  await f.restart();
  await waitFor(delivery.status, state => state.status === 'needs_clarification', '原团队授权继续');
  const original = await f.request(delivery.route);
  assert.doesNotMatch(JSON.stringify(original.body.run.automaticDelivery), /rootDir|authorityId|memberId|taskflow_session|settingsFingerprint/u);
  const another = { name: 'second', password: 'fixture-second-password' };
  assert.equal((await f.request('/api/team/members', { ...another, role: 'owner' })).status, 201);
  const other = await f.request('/api/team/login', another);
  assert.equal(other.status, 200);
  f.useCookie(other.cookie);
  const revoked = await f.request(`/api/team/members/${f.teamOwnerId}`, { role: 'observer', active: false }, {}, 'PATCH');
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  await f.restart();
  await waitFor(delivery.status, state => state.status === 'interrupted', '原团队授权撤销');
  assert.deepEqual(f.calls, { spec: 1, engineering: 0, verification: 0, start: 0 });
});

test('restart finds a saved verification proposal even when the automatic state did not receive its ID', async t => {
  const f = await fixture(t, { allowDevelopment: false });
  const delivery = await f.start();
  const blocked = await waitFor(delivery.status, state => state.status === 'failed', '夹具保存验收清单');
  assert.ok(blocked.proposalId);
  await f.restart({ checkpoint: 'verification' });
  const resumed = await waitFor(delivery.status, state => !!state.executionId, '恢复清单后启动开发');
  assert.equal(resumed.proposalId, blocked.proposalId);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });
  assert.equal(Object.hasOwn(resumed, 'pendingDispatch'), false);
});

test('restart identifies an existing verification request with unknown use and never replaces it', async t => {
  const f = await fixture(t, { allowDevelopment: false });
  const delivery = await f.start();
  const blocked = await waitFor(delivery.status, state => state.status === 'failed', '夹具保存验收清单');
  await f.restart({ checkpoint: 'verification', environment: { LLM_API_KEY: 'different-fixture-key' }, afterClose: directory => {
    const db = new DatabaseSync(path.join(directory, 'verification-planning', 'verification.sqlite'));
    try { db.prepare("UPDATE proposals SET status='generating',active=1,dispatched=1,receipt_state='not_received',receipt_hash=NULL,receipt_bytes=NULL,input_tokens=NULL,output_tokens=NULL WHERE id=?").run(blocked.proposalId); }
    finally { db.close(); }
  } });
  const stopped = await waitFor(delivery.status, state => state.status === 'interrupted', '验收请求待核对');
  assert.equal(stopped.proposalId, blocked.proposalId);
  assert.equal(stopped.usageUncertain, true);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 0 });
});

test('restart adopts only one development execution for the frozen plan and definition', async t => {
  const f = await fixture(t);
  const delivery = await f.start();
  const launched = await waitFor(delivery.status, state => !!state.executionId, '已启动开发');
  await f.restart({ checkpoint: 'development' });
  const resumed = await waitFor(delivery.status, state => !!state.executionId, '重新认领原开发');
  assert.equal(resumed.executionId, launched.executionId);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });
});

for (const conflict of ['missing', 'ambiguous', 'stale']) {
  test(`development intent with ${conflict} evidence is interrupted without a second dispatch`, async t => {
    const f = await fixture(t);
    const delivery = await f.start();
    await waitFor(delivery.status, state => !!state.executionId, '已启动开发');
    await f.restart({ checkpoint: 'development', afterClose: () => {
      const row = f.executions.get(delivery.id);
      if (conflict === 'missing') f.executions.delete(delivery.id);
      if (conflict === 'ambiguous') f.executions.set(delivery.id, [row, { ...row, id: randomUUID() }]);
      if (conflict === 'stale') row.binding.planRevision = '0'.repeat(64);
    } });
    const stopped = await waitFor(delivery.status, state => state.status === 'interrupted', '开发派发待核对');
    assert.equal(stopped.executionId, undefined);
    assert.equal(stopped.usageUncertain, true);
    assert.equal(stopped.retryVerification, undefined);
    assert.equal(f.calls.start, 1);
  });
}

test('automatic delivery requires local model consent and leaves manual approvals in place', async t => {
  const f = await fixture(t);
  for (const input of [
    { mode: 'local', automaticDelivery: { modelUsageConfirmed: true } },
    { mode: 'model', automaticDelivery: { modelUsageConfirmed: false } },
    { mode: 'model', automaticDelivery: { modelUsageConfirmed: true, transferApproval: true } },
  ]) assert.equal((await f.request(f.runsRoute, input)).status, 400);
  assert.equal((await f.request(f.runsRoute, consent, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.deepEqual(f.calls, { spec: 0, engineering: 0, verification: 0, start: 0 });

  const manual = await f.start({ mode: 'model' });
  assert.equal((await manual.status()).enabled, false);
  const { body: { run } } = await waitFor(() => f.request(manual.route), result => result.body.run?.status === 'awaiting_spec', '手动确认规格');
  assert.equal(run.approvals.spec, null);
  assert.deepEqual(f.calls, { spec: 1, engineering: 0, verification: 0, start: 0 });
});

test('submitting clarification resumes the same automatic run and a blocked candidate never completes delivery', async t => {
  const f = await fixture(t, { clarify: true });
  const delivery = await f.start();
  const blocked = await waitFor(delivery.status, state => state.status === 'needs_clarification', '业务澄清');
  assert.equal(blocked.enabled, true);
  assert.equal(blocked.stage, 'spec');
  assert.deepEqual(f.calls, { spec: 1, engineering: 0, verification: 0, start: 0 });

  const { body: { run } } = await f.request(delivery.route);
  assert.equal(run.approvals.spec, null);
  assert.equal((await f.request(f.runsRoute, consent)).status, 409);
  assert.equal((await f.request(`${delivery.route}/action`, { action: 'approve_spec', revision: run.specRevision })).status, 409);
  const { id: issueId, qa } = run.planningIssue;
  assert.deepEqual(qa.map(item => item.question), [question]);
  const answered = await f.request(`${delivery.route}/action`, {
    action: 'answer_planning_issue', issueId, continue: true, answers: { [qa[0].id]: answer },
  });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal(answered.body.run.id, delivery.id);

  const coding = await waitFor(delivery.status, state => state.stage === 'coding' && state.executionId, '自动编码');
  assert.equal(coding.status, 'running');
  const execution = f.executions.get(delivery.id);
  assert.equal(coding.executionId, execution.id);
  assert.deepEqual(f.calls, { spec: 2, engineering: 1, verification: 1, start: 1 });
  execution.status = 'validating';
  execution.workflow.stage = 'testing';
  await waitFor(delivery.status, state => state.stage === 'testing' && state.status === 'running', '自动测试');
  execution.workflow.stage = 'review';
  execution.workflow.reviewPending = true;
  await waitFor(delivery.status, state => state.stage === 'testing' && state.status === 'running' && /审查/u.test(state.message), '自动审查');
  Object.assign(execution, { status: 'failed', active: false, error: '候选仍有阻塞审查问题。' });
  execution.workflow.reviewPending = false;
  const failed = await waitFor(delivery.status, state => state.status === 'failed', '拒绝交付');
  assert.equal(failed.executionId, execution.id);
  assert.notEqual(failed.downloadAvailable, true);
  assert.equal(f.calls.start, 1);
});

test('automatic delivery completes only after the bound execution exposes its source download', async t => {
  const f = await fixture(t);
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.stage === 'coding' && state.executionId, '自动编码');
  const execution = f.executions.get(delivery.id);
  execution.status = 'restoring_delivery';
  execution.accepted = true;
  execution.workflow.stage = 'review';
  const restoring = await waitFor(delivery.status, state => state.stage === 'testing', '等待源码下载许可');
  assert.equal(restoring.status, 'running');
  assert.equal(restoring.downloadAvailable, false);
  Object.assign(execution, { status: 'accepted', active: false });
  execution.actions.canDownload = true;
  const completed = await waitFor(delivery.status, state => state.status === 'completed', '同版本交付');
  assert.equal(completed.executionId, execution.id);
  assert.equal(completed.downloadAvailable, true);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });
});

function smallDependencyEngineering() {
  const engineering = structuredClone(engineeringDraft);
  const primary = engineering.tasks[0];
  primary.workflowModule = { group: '资源', name: '资源列表' };
  primary.writePaths.push('public/index.html');
  primary.outputs.push('GET /api/resources 和首页资源列表由资源模块交付');
  engineering.tasks.push({ id: 'delivery-notes', workflowModule: { group: '资源', name: '项目交付' }, title: '项目交付',
    description: '补齐整体验收记录', requirementIds: ['R-001'], dependsOn: [primary.id], writePaths: ['README.md'],
    inputs: ['已通过资源模块'], outputs: ['README.md'], acceptance: ['列表可读取'] });
  return engineering;
}

test('a small real dependency plan compiles the joint model response and dispatches from the same authorization', async t => {
  const f = await fixture(t, { engineeringFixture: smallDependencyEngineering() });
  const delivery = await f.start();
  const state = await waitFor(delivery.status, item => item.executionId, '未分组联合草案经程序编译后启动本次开发');
  const { body: { run } } = await f.request(delivery.route);
  const { body: { proposals } } = await f.request(`${delivery.route}/verification-plans`);
  assert.equal(run.dependencyExecution, true);
  assert.equal(proposals.length, 1);
  const checked = proposals[0];
  assert.equal(checked.status, 'approved');
  assert.equal(checked.origin, 'model');
  assert.equal(checked.receiptState, 'saved');
  assert.equal(checked.id, state.proposalId);
  assert.deepEqual(checked.proposal.taskScopes.map(scope => scope.taskId), run.tasks.map(task => task.id));
  assert.ok(checked.proposal.taskScopes.every(scope => scope.httpStepIds.includes('read') && scope.browserStepIds.includes('see')));
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });
});

test('automatic delivery compiles shared observations before paying for a checklist rewrite', async t => {
  const specFixture = structuredClone(spec);
  specFixture.requirements[0].acceptance.push('页面可以读取资源');
  const shared = structuredClone(definition);
  shared.behaviorMappings.push(browserMapping('R-001-B2', ['open'], ['see']));
  const f = await fixture(t, { specFixture, verificationDefinition: shared });
  const delivery = await f.start();
  await waitFor(delivery.status, item => item.executionId, '独立观察编译并审批后派发');
  const { body: { proposals } } = await f.request(`${delivery.route}/verification-plans`);
  assert.equal(proposals.length, 1); assert.equal(proposals[0].status, 'approved');
  assert.equal(proposals[0].proposal.browser.steps.length, 3);
  assert.ok(proposals[0].history.some(item => item.status === 'failed'));
  assert.ok(proposals[0].assertionCorrections.some(item => item.kind === 'independent_behavior_observation'));
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });
});

test('automatic delivery stops when a repeated incomplete definition does not make progress', async t => {
  const { browser, ...httpOnly } = definition;
  const f = await fixture(t, { verificationDefinition: httpOnly });
  const delivery = await f.start();
  const failed = await waitFor(delivery.status, state => state.status === 'failed', '独立验收清单失败');
  assert.equal(failed.stage, 'verification');
  assert.equal(failed.downloadAvailable, false);
  assert.equal(failed.executionId, undefined);
  assert.doesNotMatch(failed.message, /预算|授权次数/u);
  assert.equal(failed.retryVerification.mode, 'generate');
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 2, start: 0 });
  const { body: { proposals } } = await f.request(`${delivery.route}/verification-plans`);
  assert.equal(proposals.length, 2);
  for (const item of proposals) {
    assert.equal(item.status, 'failed');
    assert.equal(item.approved, false);
    assert.equal(item.receiptState, 'saved');
    assert.equal(item.errorCode, 'behavior_coverage_missing');
    assert.equal(item.failureClassification.category, 'acceptance_omission');
    assert.equal(item.failureClassification.route, 'checklist_repair');
    assert.deepEqual(item.failureClassification.obligationIds, ['R-001-B1']);
  }
  assert.equal(proposals[1].repairOf, proposals[0].id);
});

test('an approved revalidated engineering plan can resume automatic verification without a new engineering request', async t => {
  const { browser: _browser, ...httpOnly } = definition;
  const f = await fixture(t, { verificationDefinition: attempt => attempt < 3 ? httpOnly : definition });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.status === 'failed', 'fixture plan approval');
  const { body: { run: plan } } = await f.request(delivery.route);
  const file = directory => path.join(directory, `${plan.projectId}.json`);
  async function restorePlanFailure(directory, { revalidated, uncertain = false }) {
    const project = JSON.parse(await readFile(file(directory), 'utf8'));
    const run = project.runs.find(item => item.id === plan.id);
    run.automaticDelivery.stage = 'plan';
    const [attempt] = run.engineeringHistory;
    attempt.coordinationRequired = uncertain;
    attempt.requestState = uncertain ? 'unconfirmed' : 'settled';
    attempt.transport.responseComplete = !uncertain;
    run.engineeringRevalidations = revalidated ? [{ attemptId: attempt.id, proposalHash: run.engineeringPlan.hash }] : [];
    await writeFile(file(directory), JSON.stringify(project), 'utf8');
  }
  await f.restart({ afterClose: directory => restorePlanFailure(directory, { revalidated: false }) });
  assert.equal((await delivery.status()).retryVerification, undefined);
  await f.restart({ afterClose: directory => restorePlanFailure(directory, { revalidated: true, uncertain: true }) });
  assert.equal((await delivery.status()).retryVerification, undefined);
  await f.restart({ afterClose: directory => restorePlanFailure(directory, { revalidated: true }) });
  const state = await delivery.status();
  assert.equal(state.retryVerification?.mode, 'generate');
  const route = `${delivery.route}/automatic-delivery/retry-verification`;
  const payload = { modelUsageConfirmed: true, updatedAt: state.updatedAt, planRevision: plan.planRevision };
  assert.equal((await f.request(route, { ...payload, planRevision: '0'.repeat(64) })).status, 409);
  const resumed = await f.request(route, payload);
  assert.equal(resumed.status, 202, JSON.stringify(resumed.body));
  await waitFor(delivery.status, item => item.executionId, 'revalidated plan development');
  const { body: { run: next } } = await f.request(delivery.route);
  assert.deepEqual(next.approvals, plan.approvals);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 3, start: 1 });
});

test('the owner can resume verification more than once without changing the confirmed plan', async t => {
  const navigationOnly = { ...definition, browser: { ...definition.browser, steps: [definition.browser.steps[0]] } };
  const { browser: _browser, ...httpOnly } = definition;
  const f = await fixture(t, { verificationDefinition: (attempt, input) => {
    if (attempt <= 2) return navigationOnly;
    if (attempt <= 4) return httpOnly;
    assert.ok(input.retryFeedback, 'the new proposal receives the prior validation problem');
    return definition;
  } });
  const delivery = await f.start();
  const failed = await waitFor(delivery.status, state => state.status === 'failed' && state.retryVerification, '缺少浏览器断言');
  assert.equal(failed.retryVerification.mode, 'generate');
  const { body: { run: old } } = await f.request(delivery.route);
  const route = `${delivery.route}/automatic-delivery/retry-verification`;
  const payload = { modelUsageConfirmed: true, planRevision: old.planRevision, updatedAt: failed.updatedAt };
  assert.equal((await f.request(route, { ...payload, modelUsageConfirmed: false })).status, 400);
  assert.equal((await f.request(route, { ...payload, planRevision: '0'.repeat(64) })).status, 409);
  assert.equal((await f.request(route, { ...payload, mode: 'plan' })).status, 409);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 2, start: 0 });
  const retried = await f.request(route, payload);
  assert.equal(retried.status, 202, JSON.stringify(retried.body));
  assert.equal((await f.request(route, payload)).status, 409);
  const failedAgain = await waitFor(delivery.status, state => state.status === 'failed' && state.updatedAt !== failed.updatedAt, '另一项清单问题仍未修复');
  assert.equal(failedAgain.retryVerification.mode, 'generate');
  assert.equal(failedAgain.executionId, undefined);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 4, start: 0 });
  assert.equal((await f.request(route, payload)).status, 409);
  const retriedAgain = await f.request(route, { ...payload, updatedAt: failedAgain.updatedAt });
  assert.equal(retriedAgain.status, 202, JSON.stringify(retriedAgain.body));
  await waitFor(delivery.status, state => state.executionId, '返工后自动编码');
  const { body: { run: next } } = await f.request(delivery.route);
  assert.deepEqual(next.approvals, old.approvals);
  assert.equal(next.id, old.id);
  const { body: { proposals } } = await f.request(`${delivery.route}/verification-plans`);
  assert.equal(proposals.length, 5);
  assert.ok(proposals.slice(0, -1).every(item => !item.approved));
  assert.equal(proposals.at(-1).approved, true);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 5, start: 1 });
});

test('a revised plan can generate fresh acceptance after an old failed execution', async t => {
  const incomplete = { ...definition, browser: { ...definition.browser, steps: [definition.browser.steps[0]] } };
  const f = await fixture(t, { allowDevelopmentReplacement: true,
    verificationDefinition: attempt => attempt === 2 || attempt === 3 ? incomplete : definition });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '首次开发开始');
  const { body: { run: first } } = await f.request(delivery.route);
  const previous = f.executions.get(delivery.id);
  Object.assign(previous, { active: false, status: 'failed', error: '旧验收清单依赖了尚未完成的任务。' });
  const failed = await waitFor(delivery.status, state => state.status === 'failed', '旧开发失败');
  assert.equal(failed.retryVerification, undefined);
  const retry = `${delivery.route}/automatic-delivery/retry-verification`;
  assert.equal((await f.request(retry, { modelUsageConfirmed: true, planRevision: first.planRevision, updatedAt: failed.updatedAt })).status, 409);

  const action = `${delivery.route}/action`;
  const tasks = first.tasks.map(task => ({ ...task, acceptance: [...task.acceptance, '单独核对当前任务实际拥有的资源路径。'] }));
  const revised = await f.request(action, { action: 'revise_plan', revision: first.planRevision, tasks, feedback: '修正逐任务验收就绪条件。' });
  assert.equal(revised.status, 200, JSON.stringify(revised.body));
  const readRun = async () => (await f.request(delivery.route)).body.run;
  const plan = await waitFor(readRun, run => run.status === 'awaiting_review', '新版计划待确认');
  assert.notEqual(plan.planRevision, first.planRevision);
  assert.deepEqual(plan.approvals.spec, first.approvals.spec);
  assert.equal((await f.request(action, { action: 'approve_plan', revision: plan.planRevision, specRevision: plan.specRevision })).status, 200);
  await waitFor(readRun, run => run.status === 'succeeded', '新版计划已确认');
  const ready = await waitFor(delivery.status, state => state.retryVerification?.mode === 'generate', '可生成新版独立验收');
  const result = await f.request(retry, { modelUsageConfirmed: true, planRevision: plan.planRevision, updatedAt: ready.updatedAt });
  assert.equal(result.status, 202, JSON.stringify(result.body));
  const stalled = await waitFor(delivery.status, state => state.status === 'failed' && state.updatedAt !== failed.updatedAt, '新版验收需要返工');
  assert.equal(stalled.executionId, null);
  assert.equal(stalled.retryVerification?.mode, 'generate');
  assert.equal((await f.request(retry, { modelUsageConfirmed: true, planRevision: plan.planRevision, updatedAt: stalled.updatedAt })).status, 202);
  const next = await waitFor(delivery.status, state => state.executionId && state.executionId !== started.executionId, '新版开发开始');
  assert.equal(f.calls.verification, 4);
  assert.equal(f.calls.start, 2);
  assert.deepEqual(f.executions.get(delivery.id).map(row => [row.id, row.status]), [[started.executionId, 'failed'], [next.executionId, 'generating']]);
});

test('同候选复验沿用原自动授权，重复请求及重启不再次派发', async t => {
  let resumed = 0;
  const f = await fixture(t, { allowSameDevelopmentRetry: true, revalidateCandidate: async ({ input, options, executions }) => {
    resumed++; assert.equal(describeExecutionSubject(options.subject).kind, 'local');
    const prior = [executions.get(input.runId)].flat().at(-1);
    const execution = { ...structuredClone(prior), id: randomUUID(), status: 'validating', active: true,
      candidateRevalidation: { sourceExecutionId: prior.id, candidateCommit: input.candidateCommit }, actions: { canDownload: false } };
    executions.set(input.runId, [...[executions.get(input.runId)].flat(), execution]); return { execution };
  } });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.executionId, '首次开发');
  const execution = f.executions.get(delivery.id);
  Object.assign(execution, { status: 'failed', active: false, totalModelCalls: 0, modelCalls: [],
    actions: { canRevalidateCandidate: true, canDownload: false } });
  const failed = await waitFor(delivery.status, state => state.status === 'failed', '失败已保存');
  const before = f.persistedRun(delivery.id).automaticDelivery.authorizationId;
  const body = { executionId: execution.id, candidateCommit: 'a'.repeat(40), manifestHash: 'b'.repeat(64),
    validatorRevision: 'c'.repeat(64), planRevision: f.persistedRun(delivery.id).planRevision, updatedAt: failed.updatedAt };
  const route = `${delivery.route}/automatic-delivery/revalidate-development`;
  assert.equal((await f.request(route, { ...body, passed: true })).status, 400);
  assert.equal((await f.request(route, { ...body, planRevision: '0'.repeat(64) })).status, 409);
  assert.equal((await f.request(route, body, { 'sec-fetch-site': 'cross-site' })).status, 403);
  const continued = await f.request(route, body); assert.equal(continued.status, 202, JSON.stringify(continued.body));
  assert.equal(f.persistedRun(delivery.id).automaticDelivery.authorizationId, before);
  const repeated = await f.request(route, body); assert.equal(repeated.status, 202, JSON.stringify(repeated.body));
  assert.equal(repeated.body.execution.id, continued.body.execution.id); assert.equal(resumed, 1);
  await f.restart();
  const reopened = await f.request(route, body); assert.equal(reopened.status, 202, JSON.stringify(reopened.body));
  assert.equal(reopened.body.execution.id, continued.body.execution.id); assert.equal(resumed, 1);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });
});

for (const mode of ['business', 'infrastructure', 'mismatched_evidence']) test(`同候选失败分流：${mode}只在实证业务不符时保留原授权增量返工`, async t => {
  const f = await fixture(t, { allowSameDevelopmentRetry: true, engineeringFixture: smallDependencyEngineering(),
    getRetryEvidence: ({ row, manifestHash }) => ({ executionId: row.id, manifestHash, tasks: [{ taskId: row.tasks[0].id,
      reason: 'verified', sourceExecutionId: row.id, candidateCommit: row.tasks[0].candidateCommit, fileCount: 1, historicalTaskStatus: 'failed',
      replayAvailable: false, functionalFailureCheckIds: [mode === 'mismatched_evidence' ? 'OTHER' : 'H1'] }] }) });
  const delivery = await f.start(); await waitFor(delivery.status, state => state.executionId, '首次开发');
  const original = f.persistedRun(delivery.id), execution = f.executions.get(delivery.id);
  Object.assign(execution, { status: 'failed', active: false, executionEngine: 'persistent_worker', executionMode: 'task_dag', totalModelCalls: 0, modelCalls: [],
    workflow: { stage: 'self_check' }, candidateRevalidation: { sourceExecutionId: randomUUID() },
    tasks: [{ id: original.tasks[0].id, status: 'failed', candidateCommit: 'a'.repeat(40),
      failureClassification: { route: mode === 'infrastructure' ? 'retry_verification' : 'coding_repair', checkIds: ['H1'] } },
    { id: 'delivery-notes', status: 'pending' }] });
  execution.budget.attemptModelCalls = 2; execution.budget.originalAuthorizationContinuation = true;
  if (mode === 'business') {
    await waitFor(delivery.status, state => state.executionId && state.executionId !== execution.id, '同任务内部返工');
    assert.equal(f.calls.start, 2);
  } else {
    await waitFor(delivery.status, state => state.status === 'failed', '保留验收失败'); assert.equal(f.calls.start, 1);
  }
  assert.equal(f.persistedRun(delivery.id).automaticDelivery.authorizationId, original.automaticDelivery.authorizationId);
});

async function checkSettledDevelopmentRetry(t, unified) {
  const f = await fixture(t, { allowSameDevelopmentRetry: true });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '首次开发开始');
  assert.equal(started.retryDevelopment, undefined);
  const { body: { run: first } } = await f.request(delivery.route);
  const execution = f.executions.get(delivery.id);
  const modelCall = { id: randomUUID(), kind: 'model', role: 'coding', dispatched: true, requestState: 'completed',
    receiptConfirmed: true, receiptHash: 'a'.repeat(64), usage };
  Object.assign(execution, { status: 'failed', active: false, error: '开发 Agent 的只读依赖校验失败。',
    totalModelCalls: 1, modelCalls: [modelCall] });
  const failed = await waitFor(delivery.status, state => state.retryDevelopment, '同版开发重试入口');
  assert.deepEqual(failed.retryDevelopment, { executionId: started.executionId });
  assert.equal(failed.usageByStage.development.totalModelCalls, 1);
  assert.equal(failed.downloadAvailable, false);
  const route = `${delivery.route}/automatic-delivery/retry-development`;
  const input = { modelUsageConfirmed: true, executionId: execution.id, planRevision: first.planRevision, updatedAt: failed.updatedAt };
  assert.equal((await f.request(route, input, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await f.request(route, { ...input, modelUsageConfirmed: false })).status, 400);
  assert.equal((await f.request(route, { ...input, executionId: randomUUID() })).status, 409);
  assert.equal((await f.request(route, { ...input, planRevision: '0'.repeat(64) })).status, 409);
  assert.equal((await f.request(route, { ...input, updatedAt: '2000-01-01T00:00:00.000Z' })).status, 409);

  execution.totalModelCalls++;
  assert.equal((await delivery.status()).retryDevelopment, undefined);
  assert.equal((await f.request(route, input)).status, 409);
  execution.totalModelCalls--;
  execution.budget.taskLimit--;
  assert.equal((await delivery.status()).retryDevelopment, undefined);
  assert.equal((await f.request(route, input)).status, 409);
  execution.budget.taskLimit++;
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });

  const advice = { taskId: 'feature', candidateCommit: 'a'.repeat(40), message: '检查更新是否保留关联字段。' };
  if (unified) {
    const claimRoute = `${delivery.route}/automatic-delivery/retry-from-failure`;
    const { recovery } = failed;
    assert.equal(recovery.action, 'development');
    assert.equal(recovery.requiresModelApproval, true);
    assert.ok(recovery.preserves.includes('verification'));
    assert.equal(recovery.input, undefined);
    assert.match(recovery.revision, /^[a-f0-9]{64}$/u);
    const claim = { revision: recovery.revision, modelUsageConfirmed: true };
    assert.equal((await f.request(claimRoute, claim, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await f.request(claimRoute, { modelUsageConfirmed: true })).status, 400);
    assert.equal((await f.request(claimRoute, { revision: claim.revision })).status, 400);
    assert.equal((await f.request(claimRoute, { ...claim, modelUsageConfirmed: false })).status, 400);
    assert.equal((await f.request(claimRoute, { ...claim, executionId: execution.id })).status, 400);
    assert.equal((await f.request(claimRoute, { ...claim, revision: '0'.repeat(64) })).status, 409);
    assert.equal(f.calls.start, 1);
    const claims = await Promise.all([f.request(claimRoute, claim), f.request(claimRoute, claim)]);
    assert.deepEqual(claims.map(item => item.status).sort(), [202, 409], JSON.stringify(claims));
  } else {
    const response = await f.request(route, { ...input, repairAdvice: advice });
    assert.equal(response.status, 202, JSON.stringify(response.body));
  }
  assert.equal((await f.request(route, input)).status, 409);
  const retried = await waitFor(delivery.status, state => state.executionId && state.executionId !== execution.id, '同版新开发开始');
  const [previous, next] = f.executions.get(delivery.id);
  if (unified) {
    assert.deepEqual(f.retryAdvice, []);
  } else {
    assert.deepEqual(f.retryAdvice, [{ ...advice, updatedAt: input.updatedAt, planRevision: input.planRevision, executionId: previous.id,
      manifestHash: f.retryAdvice[0].manifestHash }]);
    assert.match(f.retryAdvice[0].manifestHash, /^[a-f0-9]{64}$/u);
  }
  assert.deepEqual(previous.modelCalls, [modelCall]);
  assert.equal(previous.status, 'failed');
  assert.equal(previous.id, started.executionId);
  assert.equal(next.id, retried.executionId);
  assert.equal(next.proposalId, previous.proposalId);
  assert.equal(next.revision, previous.revision);
  assert.deepEqual(next.budget, previous.budget);
  assert.equal(retried.downloadAvailable, false);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 2 });
  const { body: { run: after } } = await f.request(delivery.route);
  assert.deepEqual(after.approvals, first.approvals);

  await f.restart({ checkpoint: 'development-retry' });
  const resumed = await waitFor(delivery.status, state => state.executionId === next.id, '重启后核对已派发的重试');
  assert.equal(resumed.downloadAvailable, false);
  assert.equal(f.calls.start, 2);
  Object.assign(next, { status: 'accepted', accepted: true, active: false, actions: { canDownload: true } });
  const complete = await waitFor(delivery.status, state => state.status === 'completed', '通过正式交付门禁');
  assert.equal(complete.downloadAvailable, true);
  assert.equal(complete.usageByStage.development.totalModelCalls, 1);
  assert.equal(complete.retryDevelopment, undefined);
  assert.equal(complete.recovery, undefined);
}

test('the owner can retry a settled failed development with the existing manifest and frozen limits',
  t => checkSettledDevelopmentRetry(t, false));

test('the unified failure claim restarts settled development exactly once on the same manifest and budget',
  t => checkSettledDevelopmentRetry(t, true));

test('an interrupted development can be retried only after that same failure and its receipts settle', async t => {
  const f = await fixture(t, { allowSameDevelopmentRetry: true });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '首次开发开始');
  const { body: { run: planned } } = await f.request(delivery.route);
  const execution = f.executions.get(delivery.id);
  const unresolvedCall = { id: randomUUID(), kind: 'model', role: 'coding', dispatched: true, requestState: 'unknown',
    receiptConfirmed: false, usage: { inputTokens: null, outputTokens: null } };
  Object.assign(execution, { status: 'reconciliation_required', totalModelCalls: 1, modelCalls: [unresolvedCall] });
  const interrupted = await waitFor(delivery.status, state => state.status === 'interrupted', '开发结果待核对');
  assert.equal(interrupted.usageUncertain, true);
  assert.equal(interrupted.retryDevelopment, undefined);

  const route = `${delivery.route}/automatic-delivery/retry-development`;
  const input = { modelUsageConfirmed: true, executionId: started.executionId, planRevision: planned.planRevision, updatedAt: interrupted.updatedAt };
  assert.equal((await f.request(route, input)).status, 409);
  Object.assign(execution, { status: 'failed', active: false, error: '原失败开发已经停止。' });
  assert.equal((await delivery.status()).retryDevelopment, undefined);
  assert.equal((await f.request(route, input)).status, 409);

  const confirmedCall = { ...unresolvedCall, requestState: 'completed', receiptConfirmed: true, receiptHash: 'a'.repeat(64), usage };
  execution.modelCalls = [{ ...confirmedCall, requestState: 'unknown' }];
  assert.equal((await delivery.status()).retryDevelopment, undefined, 'a known token total alone does not prove a settled request');
  assert.equal((await f.request(route, input)).status, 409);
  execution.modelCalls = [confirmedCall];
  const originalRevision = execution.revision;
  execution.revision = 'e'.repeat(64);
  assert.equal((await delivery.status()).retryDevelopment, undefined);
  assert.equal((await f.request(route, input)).status, 409);
  execution.revision = originalRevision;

  const eligible = await waitFor(delivery.status, state => state.retryDevelopment, '已结算的同版开发重试入口');
  assert.deepEqual(eligible.retryDevelopment, { executionId: started.executionId });
  assert.equal(eligible.usageByStage.development.uncertainRequests, 0);
  assert.equal(eligible.downloadAvailable, false);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });
  const authorized = { ...input, updatedAt: eligible.updatedAt };
  assert.equal((await f.request(route, { ...authorized, modelUsageConfirmed: false })).status, 400);
  assert.equal((await f.request(route, { ...authorized, planRevision: '0'.repeat(64) })).status, 409);

  const accepted = await f.request(route, authorized);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  assert.equal((await f.request(route, authorized)).status, 409);
  const next = await waitFor(delivery.status, state => state.executionId && state.executionId !== started.executionId, '明确授权后重新启动开发');
  const [old, retry] = f.executions.get(delivery.id);
  assert.equal(old.id, started.executionId);
  assert.equal(old.status, 'failed');
  assert.deepEqual(old.modelCalls, [confirmedCall]);
  assert.equal(retry.id, next.executionId);
  assert.equal(retry.proposalId, old.proposalId);
  assert.equal(retry.revision, originalRevision);
  assert.deepEqual(retry.budget, old.budget);
  assert.notEqual(next.usageUncertain, true);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 2 });
});

const recoveryOwnerCommit = '0'.repeat(40), recoveryIntegrationCommit = '1'.repeat(40);
const recoveryIssueId = 'ISSUE-' + '2'.repeat(20);
const planningCheckpointBusy = '项目仍有规划操作在途，请等待阶段边界后应用。';

function settleReviewFailure(execution, overrides = {}) {
  const issue = { id: recoveryIssueId, severity: 'blocking', status: 'open' };
  Object.assign(execution, { status: 'failed', active: false, executionEngine: 'persistent_worker', executionMode: 'task_dag',
    workflow: { stage: 'review' },
    reviewHistory: [{ status: 'completed', candidateCommit: recoveryIntegrationCommit, issues: [issue] }],
    failureHelp: { action: 'retry', detail: '集成审查有上游阻塞。' },
    totalModelCalls: 1, modelCalls: [{ id: randomUUID(), role: 'review', kind: 'model', dispatched: true,
      requestState: 'completed', receiptConfirmed: true, receiptHash: 'a'.repeat(64), usage }], ...overrides });
}

function reviewedRetryEvidence({ row, manifestHash }) {
  const owner = { taskId: 'foundation', candidateCommit: recoveryOwnerCommit };
  return { executionId: row.id, manifestHash,
    tasks: [{ ...owner, reason: 'verified', sourceExecutionId: row.id }],
    integrationReviewBlockers: [{ reviewIssueId: recoveryIssueId, reviewCandidateCommit: recoveryIntegrationCommit,
      file: 'src/app.mjs', line: 8, eligibleAncestors: [owner] }],
  };
}

function frozenChecklistDependencyFixture() {
  const original = '成员可以新建资源、查看资源列表并更新资源状态。';
  const persistence = '审核者可检查重启后资源状态仍可正确读取。';
  const projectSource = original + persistence;
  const specFixture = { ...structuredClone(spec), summary: projectSource,
    roles: ['成员：维护和查看资源', '审核者：检查重启后资源状态'], requirements: [
      { ...spec.requirements[0], title: '维护资源', description: original, sourceQuote: original, acceptance: ['可创建资源，查看资源列表并更新资源状态。'] },
      { id: 'R-002', title: '资源状态持久化', description: persistence, sourceQuote: persistence, acceptance: ['重启后读回资源当前状态。'] },
    ] };
  const engineering = smallDependencyEngineering();
  engineering.routes[0].response = '返回所有资源';
  engineering.routes.push({ ...engineering.routes[0], id: 'route-create', method: 'POST',
    request: '新建资源', response: '返回新建资源对象', errors: [] },
  { ...engineering.routes[0], id: 'route-state', method: 'PATCH', path: '/api/resources/:id',
    request: '更新资源状态', response: '返回更新后的资源对象', errors: [] });
  engineering.routes[0].requirementIds = ['R-001', 'R-002'];
  engineering.views[0].requirementIds = ['R-001', 'R-002'];
  engineering.views[0].selectors.push({ testId: 'resource-title', role: 'textbox' }, { testId: 'resource-create', role: 'button' },
    { testId: 'resource-state', role: 'combobox' }, { testId: 'resource-result', role: 'status' });
  engineering.tasks[0].outputs = ['src/app.mjs provides GET /api/resources and POST /api/resources and PATCH /api/resources/:id'];
  Object.assign(engineering.tasks[1], { id: 'verify-persistence', title: '状态持久化读回', requirementIds: ['R-002'],
    workflowModule: { group: '资源', name: '状态读回' }, description: '在页面展示持久化的资源状态。',
    writePaths: ['public/persisted.js'], outputs: ['public/persisted.js'], acceptance: ['重启后读回原资源当前状态。'] });
  const step = (id, method, path, status, assertions, dependsOn, options) => ({ id, type: 'request', dependsOn,
    requirementIds: ['R-001'], request: { id: `${id}-request`, method, path,
      assertions: [{ id: `${id}-status`, op: 'status', value: status }, ...assertions], ...options } });
  const frozen = structuredClone(definition);
  for (const step of frozen.browser.steps) step.requirementIds = ['R-001', 'R-002'];
  frozen.browser.steps.push(browserStep('fill-resource-title', 'fill', { testId: 'resource-title', value: '资源' }),
    browserStep('create-resource', 'click', { testId: 'resource-create' }),
    browserStep('show-created-resource', 'text', { testId: 'resource-result', value: '资源：待处理' }),
    browserStep('select-closed-resource', 'select', { testId: 'resource-state', value: 'closed' }),
    browserStep('show-updated-resource', 'text', { testId: 'resource-result', value: '资源：已关闭' }),
    browserStep('reopen-resource-page', 'relaunchBrowser', { path: '/' }, ['R-002']),
    browserStep('show-persisted-resource', 'text', { testId: 'resource-result', value: '资源：已关闭' }, ['R-002']));
  frozen.behaviorMappings.push(browserMapping('R-001-B1', ['fill-resource-title', 'create-resource'], ['show-created-resource']),
    browserMapping('R-001-B1', ['select-closed-resource'], ['show-updated-resource']),
    browserMapping('R-002-B1', ['reopen-resource-page'], ['show-persisted-resource']));
  frozen.steps = [
    step('read-empty', 'GET', '/api/resources', 200, [{ id: 'empty', op: 'jsonLength', path: '$', value: 0 }], []),
    step('create', 'POST', '/api/resources', 201, [{ id: 'state-initial', op: 'jsonEquals', path: '$.status', value: 'pending' }],
      ['read-empty'], { body: { title: '资源' }, captures: [{ name: 'id', path: '$.id' }] }),
    step('set-state', 'PATCH', '/api/resources/${id}', 200, [{ id: 'state-written', op: 'jsonEquals', path: '$.status', value: 'closed' }],
      ['create'], { body: { status: 'closed' } }),
    { id: 'restart', type: 'restart', dependsOn: ['create'], requirementIds: ['R-001'] },
    { ...step('read-persisted', 'GET', '/api/resources', 200,
      [{ id: 'state-persisted', op: 'jsonEquals', path: '$[0].status', value: 'closed' }], ['restart']), requirementIds: ['R-002'] },
  ];
  return { projectSource, specFixture, engineeringFixture: engineering, verificationDefinition: frozen, freezeDevelopment: true, allowDevelopmentReplacement: true };
}

function settleChecklistDependencyFailure(execution) {
  const failureHelp = { action: 'review_checklist', detail: '读回资源状态前未执行本次验收的状态写入。',
    code: 'http_state_dependency_missing', checkId: 'state-persisted', taskId: 'verify-persistence' };
  settleReviewFailure(execution, { workflow: { stage: 'testing' }, failureHelp, reviewHistory: [], budget: { maxIntegrationReworks: 1 },
    tasks: [{ id: 'task-list', status: 'completed', candidateCommit: recoveryOwnerCommit },
      { id: 'verify-persistence', status: 'failed', errorCode: 'verification_failed', candidateCommit: recoveryIntegrationCommit,
        checks: { http: [{ id: 'state-persisted', passed: false, expected: 'closed', actual: '响应未满足固定断言' }] } }] });
  execution.modelCalls[0].role = 'coding';
}

test('settled frozen checklist dependency repair waits for the planning barrier and continues with the original authorization', async t => {
  let imports = 0;
  const f = await fixture(t, {
    ...frozenChecklistDependencyFixture(),
    wrapVerificationService: service => ({
      ...service,
      async importDefinition(input) {
        if (++imports === 1) throw Object.assign(new HttpError(409, planningCheckpointBusy), { code: 'project_busy' });
        return service.importDefinition(input);
      },
    }),
  });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId || state.status === 'failed', '原清单启动开发');
  const { body: { run: initial } } = await f.request(delivery.route);
  assert.ok(started.executionId, JSON.stringify(initial.engineeringHistory?.at(-1) ?? started));
  const verificationRoute = `${delivery.route}/verification-plans`;
  const { body: { proposals: [frozen] } } = await f.request(verificationRoute);
  assert.equal(frozen.frozenForCoding, true);
  assert.equal(frozen.id, started.proposalId);
  assert.deepEqual(frozen.proposal.taskScopes.find(scope => scope.taskId === 'verify-persistence').httpStepIds, ['read-persisted']);
  assert.deepEqual(frozen.proposal.steps.find(step => step.id === 'restart').dependsOn, ['create']);
  settleChecklistDependencyFailure(f.executions.get(delivery.id));

  const resumed = await waitFor(delivery.status,
    state => state.status === 'failed' || state.executionId && state.executionId !== started.executionId, '修订缺失依赖并自动开始开发');
  assert.notEqual(resumed.status, 'failed', JSON.stringify(resumed));
  const { body: { run: revised } } = await f.request(delivery.route);
  const { body: { proposals } } = await f.request(verificationRoute);
  const [old, corrected] = proposals;
  assert.equal(proposals.length, 2);
  assert.equal(old.id, frozen.id);
  assert.equal(old.status, 'superseded');
  assert.equal(old.frozenForCoding, true);
  assert.deepEqual(old.proposal, frozen.proposal);
  assert.deepEqual(old.approval, frozen.approval);
  assert.deepEqual(old.receipt, frozen.receipt);
  assert.equal(corrected.id, resumed.proposalId);
  assert.notEqual(corrected.id, frozen.id);
  assert.equal(corrected.current, true);
  assert.equal(corrected.status, 'approved');
  assert.equal(corrected.binding.planRevision, revised.planRevision);
  const expected = structuredClone(frozen.proposal);
  expected.steps.find(step => step.id === 'restart').dependsOn.push('set-state');
  assert.deepEqual(corrected.proposal, expected);
  assert.equal(revised.id, initial.id);
  assert.equal(revised.specRevision, initial.specRevision);
  assert.deepEqual(revised.approvals.spec, initial.approvals.spec);
  assert.notEqual(revised.planRevision, initial.planRevision);
  assert.equal(revised.approvals.plan.revision, revised.planRevision);
  assert.equal(revised.automaticDelivery.authorizationId, initial.automaticDelivery.authorizationId);
  assert.ok(revised.revisionHistory.plan.some(plan => plan.revision === initial.planRevision
    && plan.approvals.plan.revision === initial.planRevision));
  const graph = tasks => tasks.map(({ id, requirementIds, dependsOn, writePaths }) => ({ id, requirementIds, dependsOn, writePaths }));
  assert.deepEqual(graph(revised.tasks), graph(initial.tasks));

  const [originalAttempt, replacement] = f.executions.get(delivery.id);
  assert.equal(originalAttempt.id, started.executionId);
  assert.equal(originalAttempt.status, 'failed');
  assert.equal(originalAttempt.current, false);
  assert.equal(replacement.id, resumed.executionId);
  assert.equal(replacement.revision, corrected.revision);
  assert.equal(imports, 2);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 2 });
  Object.assign(replacement, { active: false, accepted: true, status: 'accepted', candidateCommit: '3'.repeat(40), actions: { canDownload: true } });
  const complete = await waitFor(delivery.status, state => state.status === 'completed', '修订后的独立验收结束');
  assert.equal(complete.downloadAvailable, true);
  assert.equal(complete.candidateCommit, replacement.candidateCommit);
});

test('frozen checklist recovery reopens a persisted planning-barrier failure with its original authorization', async t => {
  let pauseImport = true, imports = 0;
  const f = await fixture(t, {
    ...frozenChecklistDependencyFixture(),
    wrapVerificationService: service => ({
      ...service,
      async importDefinition(input) {
        imports++;
        // The original controller had already published this planning-barrier error as failed.
        if (pauseImport) throw new HttpError(409, planningCheckpointBusy);
        return service.importDefinition(input);
      },
    }),
  });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId || state.status === 'failed', '冻结原清单');
  assert.ok(started.executionId, JSON.stringify(started));
  settleChecklistDependencyFailure(f.executions.get(delivery.id));
  const paused = await waitFor(delivery.status, state => state.status === 'failed', '新计划确认后的清单保存停点');
  assert.equal(paused.stage, 'plan-approval');
  assert.equal(paused.message, planningCheckpointBusy);
  const { body: { proposals: original } } = await f.request(`${delivery.route}/verification-plans`);
  assert.equal(original.length, 1);
  assert.equal(imports, 1);
  const checkpoint = f.checkpoints.get('checklist-plan-approved').runs.at(-1);
  assert.equal(checkpoint.automaticDelivery.checklistRecovery.proposalId, original[0].id);
  assert.equal(checkpoint.approvals.plan.revision, checkpoint.planRevision);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });

  pauseImport = false;
  await f.restart();
  const resumed = await waitFor(delivery.status, state => state.status === 'failed' || state.executionId && state.executionId !== started.executionId, '重启后恢复清单修订');
  assert.notEqual(resumed.status, 'failed', JSON.stringify(resumed));
  const { body: { run } } = await f.request(delivery.route);
  const { body: { proposals: recovered } } = await f.request(`${delivery.route}/verification-plans`);
  assert.equal(run.planRevision, checkpoint.planRevision);
  assert.equal(run.automaticDelivery.authorizationId, checkpoint.automaticDelivery.authorizationId);
  assert.equal(recovered.length, 2);
  assert.equal(recovered[0].id, original[0].id);
  assert.equal(recovered[1].id, resumed.proposalId);
  assert.equal(recovered[1].status, 'approved');
  assert.equal(imports, 2);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 2 });
});

test('single-start delivery routes one attested integration blocker to its owner and preserves the original approval', async t => {
  let inspected = 0;
  const f = await fixture(t, { allowSameDevelopmentRetry: true, getRetryEvidence(identity) {
    inspected++;
    return reviewedRetryEvidence(identity);
  } });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '开发开始');
  const { body: { run: initial } } = await f.request(delivery.route);
  const execution = f.executions.get(delivery.id);
  settleReviewFailure(execution);
  const next = await waitFor(delivery.status, state => state.executionId && state.executionId !== started.executionId, '自动派发上游修复');
  assert.equal(inspected, 1);
  assert.equal(next.downloadAvailable, false);
  const [original, repairing] = f.executions.get(delivery.id);
  assert.equal(original.id, started.executionId);
  assert.equal(original.status, 'failed');
  assert.equal(repairing.id, next.executionId);
  assert.equal(repairing.proposalId, original.proposalId);
  assert.equal(repairing.revision, original.revision);
  assert.deepEqual(repairing.budget, original.budget);
  const [advice] = f.retryAdvice;
  assert.equal(advice.taskId, 'foundation');
  assert.equal(advice.executionId, original.id);
  assert.equal(advice.planRevision, initial.planRevision);
  assert.equal(advice.reviewIssueId, recoveryIssueId);
  assert.equal(advice.reviewCandidateCommit, recoveryIntegrationCommit);
  assert.equal(advice.candidateCommit, recoveryOwnerCommit);
  assert.equal(f.checkpoints.get('development-retry').runs.at(-1).automaticDelivery.authorizationId,
    f.checkpoints.get('development').runs.at(-1).automaticDelivery.authorizationId);
  assert.equal(f.calls.start, 2);
  Object.assign(repairing, { active: false, accepted: true, status: 'accepted', candidateCommit: '3'.repeat(40), actions: { canDownload: true } });
  const complete = await waitFor(delivery.status, state => state.status === 'completed', '原工作流完成交付');
  assert.equal(complete.downloadAvailable, true);
  assert.equal(complete.candidateCommit, repairing.candidateCommit);
  const { body: { run: final } } = await f.request(delivery.route);
  assert.deepEqual(final.approvals, initial.approvals);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 2 });
});

function integratedBrowserDeleteFixture() {
  const projectSource = `${source}成员可以删除列表中的任务卡片。`;
  const specFixture = { ...structuredClone(spec), summary: projectSource };
  Object.assign(specFixture.requirements[0], { description: projectSource, sourceQuote: projectSource,
    acceptance: ['可查看资源列表并删除任务卡片。'] });
  const engineeringFixture = smallDependencyEngineering();
  const route = engineeringFixture.routes[0];
  engineeringFixture.routes.push({ ...route, id: 'route-delete-task', method: 'DELETE', path: '/api/tasks/:id', request: '指定卡片编号', response: '返回删除结果' });
  engineeringFixture.views[0].selectors.push({ testId: 'column-todo', role: 'list' }, { testId: 'task-card', role: 'listitem' },
    { testId: 'task-delete-button', role: 'button' });
  engineeringFixture.tasks[0].outputs.push('DELETE /api/tasks/:id 由 task-delete-button 执行本任务的卡片删除。');
  const verificationDefinition = structuredClone(definition);
  verificationDefinition.steps.push({ id: 'delete', type: 'request', dependsOn: [], requirementIds: ['R-001'], request: {
    id: 'delete-task', method: 'DELETE', path: '/api/tasks/1', assertions: [{ id: 'delete-status', op: 'status', value: 200 }],
  } });
  const step = (id, op, fields) => ({ id, session: 'visitor', requirementIds: ['R-001'], op, ...fields });
  verificationDefinition.browser.steps.push(step('present', 'containsItem', { testId: 'column-todo', itemTestId: 'task-card', value: '旧任务' }),
    step('before-delete', 'count', { testId: 'task-card', value: 1 }),
    step('single-delete', 'click', { testId: 'task-delete-button', itemTestId: 'task-card', sourceText: '旧任务' }),
    step('after-delete', 'count', { testId: 'task-card', value: 0 }));
  verificationDefinition.behaviorMappings.push(browserMapping('R-001-B1', ['single-delete'], ['after-delete']));
  return { projectSource, specFixture, engineeringFixture, verificationDefinition };
}

for (const explicit of [false, true]) test(explicit
  ? 'the normal recovery request routes proven integrated browser deletion to the original writer'
  : 'automatic delivery routes proven integrated browser deletion to the original writer', async t => {
  let provideProof = !explicit, inspected = 0;
  const f = await fixture(t, { ...integratedBrowserDeleteFixture(), allowSameDevelopmentRetry: true,
    getRetryEvidence({ row, manifestHash }) {
      inspected++;
      return { executionId: row.id, manifestHash,
        integrationBrowserDelete: { checkId: 'after-delete', candidateCommit: provideProof ? recoveryIntegrationCommit : 'f'.repeat(40),
          taskId: 'task-list', ownerCandidateCommit: recoveryOwnerCommit },
        tasks: [{ taskId: 'task-list', reason: 'verified', sourceExecutionId: row.id, candidateCommit: recoveryOwnerCommit, historicalTaskStatus: 'completed' }],
      };
    } });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '开发开始');
  const original = f.executions.get(delivery.id);
  settleReviewFailure(original, { workflow: { stage: 'testing' }, reviewHistory: [],
    failureHelp: { action: 'retry', taskId: 'delivery-notes', checkId: 'BROWSER-DESKTOP-after-delete', detail: '单次点击后卡片仍存在。' },
    tasks: [{ id: 'task-list', status: 'completed', candidateCommit: recoveryOwnerCommit },
      { id: 'delivery-notes', status: 'failed', errorCode: 'verification_failed', candidateCommit: recoveryIntegrationCommit,
        checks: { http: [{ id: 'delete-status', passed: true }], browser: [{ id: 'BROWSER-DESKTOP-after-delete', expected: 0, passed: false }] } }],
  });
  original.modelCalls[0].role = 'coding';
  if (explicit) {
    const failed = await waitFor(delivery.status, state => state.status === 'failed', '未核对候选保持失败');
    assert.equal(failed.executionId, original.id);
    assert.equal(f.calls.start, 1);
    assert.equal(failed.recovery.action, 'development');
    provideProof = true;
    const claimed = await f.request(`${delivery.route}/automatic-delivery/retry-from-failure`, {
      revision: failed.recovery.revision, modelUsageConfirmed: true,
    });
    assert.equal(claimed.status, 202, JSON.stringify(claimed.body));
  }
  const retry = await waitFor(delivery.status, state => state.executionId && state.executionId !== started.executionId, '重新启动原删除任务');
  assert.equal(inspected, explicit ? 2 : 1);
  assert.equal(retry.proposalId, original.proposalId);
  assert.equal(f.retryAdvice.length, 1);
  const [advice] = f.retryAdvice;
  assert.equal(advice.taskId, 'task-list');
  assert.equal(advice.candidateCommit, recoveryOwnerCommit);
  assert.equal(advice.browserCheckId, 'after-delete');
  assert.equal(advice.browserCandidateCommit, recoveryIntegrationCommit);
  assert.equal(advice.executionId, original.id);
  const checkpoint = f.checkpoints.get('development-retry').runs.at(-1).automaticDelivery;
  assert.deepEqual(checkpoint.automaticDevelopmentRepairs, [{ executionId: original.id, scope: '["browser_delete","task-list","after-delete"]' }]);
  assert.equal(checkpoint.authorizationId === f.checkpoints.get('development').runs.at(-1).automaticDelivery.authorizationId, !explicit);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 2 });
});

function settleBrowserFailure(execution, { candidateCommit = recoveryOwnerCommit, view = 'DESKTOP', repeated = false } = {}) {
  const checkId = `BROWSER-${view}-see`;
  settleReviewFailure(execution, { workflow: { stage: 'testing' }, reviewHistory: [],
    failureHelp: { action: repeated ? 'inspect' : 'retry', detail: '资源列表未显示。', taskId: 'task-list', checkId },
    tasks: [{ id: 'task-list', status: 'failed', errorCode: repeated ? 'rework_no_progress' : 'verification_failed', candidateCommit,
      checks: { browser: [{ id: checkId, passed: false, expected: true }] } }, { id: 'delivery-notes', status: 'pending' }],
  });
  execution.modelCalls[0].role = 'coding';
}

function browserRetryEvidence({ row, manifestHash }) {
  const [task] = row.tasks;
  return { executionId: row.id, manifestHash, tasks: [{ taskId: task.id, reason: 'verified', sourceExecutionId: row.id,
    candidateCommit: task.candidateCommit, diagnosisCommit: task.candidateCommit, historicalTaskStatus: 'failed',
    fileCount: 2, replayAvailable: false }], integrationReviewBlockers: [], carriedTaskRepairAdvice: [] };
}

for (const repeated of [false, true]) test(repeated
  ? 'delivery can retry a settled no-progress browser check once using its exact verified evidence'
  : 'delivery retries one current owner on a verified browser failure and never retries it twice', async t => {
  let inspected = 0;
  const f = await fixture(t, { engineeringFixture: smallDependencyEngineering(), allowSameDevelopmentRetry: true,
    integrationRetryLimit: 2, getRetryEvidence(identity) { inspected++; return browserRetryEvidence(identity); } });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '开发开始');
  const { body: { run: before } } = await f.request(delivery.route);
  settleBrowserFailure(f.executions.get(delivery.id), { repeated });
  const next = await waitFor(delivery.status, state => state.executionId && state.executionId !== started.executionId, '自动重试浏览器失败的任务');
  assert.equal(next.status, 'running');
  assert.equal(next.downloadAvailable, false);
  const [original, retry] = f.executions.get(delivery.id);
  assert.equal(original.id, started.executionId);
  assert.equal(retry.proposalId, original.proposalId);
  assert.equal(retry.revision, original.revision);
  assert.deepEqual(retry.budget, original.budget);
  assert.deepEqual(f.retryAdvice, []);
  assert.equal(f.checkpoints.get('development-retry').runs.at(-1).automaticDelivery.authorizationId,
    f.checkpoints.get('development').runs.at(-1).automaticDelivery.authorizationId);

  await f.restart({ checkpoint: 'development-retry' });
  await waitFor(delivery.status, state => state.executionId === retry.id, '恢复原重试记录');
  settleBrowserFailure(retry, { candidateCommit: recoveryIntegrationCommit, view: 'MOBILE', repeated });
  const failed = await waitFor(delivery.status, state => state.status === 'failed', '仍失败的任务停止自动重试');
  assert.equal(failed.executionId, retry.id);
  assert.deepEqual(failed.retryDevelopment, { executionId: retry.id });
  const { body: { run: after } } = await f.request(delivery.route);
  assert.deepEqual(after.approvals, before.approvals);
  assert.equal(inspected, 2);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 2 });
});

test('automatic browser retry requires current candidate evidence, current assertion and a pending dependent', async t => {
  for (const [name, { changeRow, changeEvidence }] of [
    ['different diagnosis candidate', { changeEvidence: evidence => { evidence.tasks[0].diagnosisCommit = recoveryIntegrationCommit; } }],
    ['different approved expectation', { changeRow: row => { row.tasks[0].checks.browser[0].expected = false; } }],
    ['no pending dependent', { changeRow: row => { row.tasks[1].status = 'completed'; } }],
    ['multiple failed owners', { changeRow: row => { row.tasks.push({ id: 'other', status: 'failed' }); } }],
  ]) await t.test(name, async t => {
    const f = await fixture(t, { engineeringFixture: smallDependencyEngineering(), allowSameDevelopmentRetry: true,
      getRetryEvidence(identity) { const evidence = browserRetryEvidence(identity); changeEvidence?.(evidence); return evidence; } });
    const delivery = await f.start();
    const started = await waitFor(delivery.status, state => state.executionId, '开发开始');
    const row = f.executions.get(delivery.id);
    settleBrowserFailure(row);
    changeRow?.(row);
    const failed = await waitFor(delivery.status, state => state.status === 'failed', '保持未经证实的失败');
    assert.equal(failed.executionId, started.executionId);
    assert.equal(f.calls.start, 1);
  });
});

test('a settled browser candidate survives later proposal errors and resumes coding without reopening the checklist', async t => {
  for (const verified of [true, false]) await t.test(verified ? 'confirmed scoped check' : 'missing scope proof', async t => {
    const f = await fixture(t, { engineeringFixture: smallDependencyEngineering(), allowSameDevelopmentRetry: true,
      getRetryEvidence(identity) {
        const evidence = browserRetryEvidence(identity);
        if (verified) evidence.tasks[0].browserFailureCheckIds = [identity.row.failureHelp.checkId];
        return evidence;
      } });
    const delivery = await f.start();
    const started = await waitFor(delivery.status, state => state.executionId, '开发开始');
    const failedTask = f.executions.get(delivery.id);
    settleBrowserFailure(failedTask);
    failedTask.tasks[0].errorCode = 'retry_exhausted';
    if (!verified) {
      const failed = await waitFor(delivery.status, state => state.status === 'failed', '未核对浏览器范围，保留原失败');
      assert.equal(failed.executionId, started.executionId);
      assert.equal(f.calls.start, 1);
      return;
    }
    const next = await waitFor(delivery.status, state => state.executionId && state.executionId !== started.executionId, '同一候选失败点续跑');
    assert.equal(next.stage, 'coding');
    assert.equal(next.proposalId, started.proposalId);
    assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 2 });
  });
});

test('automatic development continues a failed task only with every open Review issue backed by the exact candidate', async t => {
  const issueIds = [recoveryIssueId, 'ISSUE-' + '3'.repeat(20)];
  const issues = issueIds.map(id => ({ id, severity: 'blocking', status: 'open' }));
  for (const complete of [true, false]) await t.test(complete ? 'all original issues' : 'partial source evidence', async t => {
    const f = await fixture(t, { engineeringFixture: smallDependencyEngineering(), allowSameDevelopmentRetry: true,
      getRetryEvidence(identity) {
        const evidence = browserRetryEvidence(identity);
        Object.assign(evidence.tasks[0], { reviewContinuationAvailable: true, reviewBlockingIssueIds: complete ? issueIds : issueIds.slice(0, 1) });
        return evidence;
      } });
    const delivery = await f.start();
    const started = await waitFor(delivery.status, state => state.executionId, '开发开始');
    const row = f.executions.get(delivery.id);
    settleReviewFailure(row, {
      reviewHistory: [{ status: 'completed', candidateCommit: recoveryOwnerCommit, issues }],
      tasks: [{ id: 'task-list', status: 'failed', candidateCommit: recoveryOwnerCommit, checks: { review: 'completed', issues } },
        { id: 'delivery-notes', status: 'pending' }],
    });
    const state = await waitFor(delivery.status, value => complete
      ? value.executionId && value.executionId !== started.executionId : value.status === 'failed', '已核对复验范围');
    assert.equal(state.proposalId, started.proposalId);
    assert.equal(state.stage, complete ? 'coding' : 'testing');
    assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: complete ? 2 : 1 });
  });
});

test('delivery does not dispatch an unverified owner or evidence from a different execution', async t => {
  for (const [label, change] of [
    ['ambiguous owner', evidence => evidence.integrationReviewBlockers[0].eligibleAncestors.push({ taskId: 'second', candidateCommit: '3'.repeat(40) })],
    ['unverified source', evidence => { evidence.tasks[0].reason = 'source_unverified'; }],
    ['foreign execution', evidence => { evidence.executionId = randomUUID(); }],
  ]) await t.test(label, async t => {
    const f = await fixture(t, { allowSameDevelopmentRetry: true, getRetryEvidence(identity) {
      const evidence = reviewedRetryEvidence(identity);
      change(evidence);
      return evidence;
    } });
    const delivery = await f.start();
    const started = await waitFor(delivery.status, state => state.executionId, '开发开始');
    settleReviewFailure(f.executions.get(delivery.id));
    const failed = await waitFor(delivery.status, state => state.status === 'failed', '保留原失败');
    assert.equal(failed.executionId, started.executionId);
    assert.equal(failed.downloadAvailable, false);
    assert.equal(f.calls.start, 1);
    assert.deepEqual(f.retryAdvice, []);
  });
});

test('a signed unused repair instruction resumes only after the original call receipt is complete', async t => {
  for (const receiptConfirmed of [true, false]) await t.test(receiptConfirmed ? 'settled' : 'missing receipt', async t => {
    let inspected = 0;
    const f = await fixture(t, { allowSameDevelopmentRetry: true, getRetryEvidence({ row, manifestHash }) {
      inspected++;
      return { executionId: row.id, manifestHash, tasks: [], carriedTaskRepairAdvice: [{ taskId: 'foundation', executionId: 'old',
        candidateCommit: recoveryOwnerCommit, reviewIssueId: recoveryIssueId, reviewCandidateCommit: recoveryIntegrationCommit }] };
    } });
    const delivery = await f.start();
    const started = await waitFor(delivery.status, state => state.executionId, '开发开始');
    const original = f.executions.get(delivery.id);
    settleReviewFailure(original, { reviewHistory: [], tasks: [{ id: 'foundation', status: 'pending' }] });
    original.modelCalls[0].receiptConfirmed = receiptConfirmed;
    const settled = await waitFor(delivery.status, state => receiptConfirmed ? state.executionId && state.executionId !== started.executionId
      : state.status === 'failed', '已核验的原返工');
    assert.equal(inspected, receiptConfirmed ? 1 : 0);
    assert.equal(f.calls.start, receiptConfirmed ? 2 : 1);
    assert.equal(settled.downloadAvailable, false);
    assert.deepEqual(f.retryAdvice, [], 'an existing signed instruction is consumed by the execution service');
  });
});

test('delivery retains the recovery record after restart and stops when the same blocker recurs', async t => {
  let inspected = 0;
  const f = await fixture(t, { allowSameDevelopmentRetry: true, getRetryEvidence(identity) {
    inspected++;
    return reviewedRetryEvidence(identity);
  } });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '开发开始');
  settleReviewFailure(f.executions.get(delivery.id));
  const retried = await waitFor(delivery.status, state => state.executionId && state.executionId !== started.executionId, '自动派发一次返工');
  await f.restart({ checkpoint: 'development-retry' });
  await waitFor(delivery.status, state => state.executionId === retried.executionId, '重启后认回原返工');
  settleReviewFailure(f.executions.get(delivery.id).at(-1));
  const failed = await waitFor(delivery.status, state => state.status === 'failed', '同一阻塞未通过');
  assert.equal(failed.executionId, retried.executionId);
  assert.equal(f.calls.start, 2);
  assert.equal(inspected, 1);
});

test('restart routes a proven shared-file review blocker despite prior fallback, under the original authorization', async t => {
  let installedOwnershipProof = false, reviewedExecutionId;
  const f = await fixture(t, { allowSameDevelopmentRetry: true, getRetryEvidence(identity) {
    const evidence = reviewedRetryEvidence(identity);
    if (identity.row.workflow.errorCode === 'worker_preparation_failed') {
      evidence.reviewedExecutionId = reviewedExecutionId;
      evidence.tasks[0].sourceExecutionId = reviewedExecutionId;
    }
    if (['rework_no_progress', 'worker_preparation_failed'].includes(identity.row.workflow.errorCode)) {
      const blocker = evidence.integrationReviewBlockers[0];
      blocker.ownerProof = installedOwnershipProof ? 'git_review_line' : 'unresolved';
      blocker.reviewMessage = '任务确认已删除后应刷新列表和统计。';
    }
    return evidence;
  } });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '初次开发');
  const original = f.persistedRun(delivery.id);
  settleReviewFailure(f.executions.get(delivery.id));
  const previous = await waitFor(delivery.status, state => state.executionId && state.executionId !== started.executionId, '普通返工已派发');
  reviewedExecutionId = previous.executionId;
  settleReviewFailure(f.executions.get(delivery.id).at(-1), { workflow: { stage: 'review', errorCode: 'rework_no_progress' } });
  await waitFor(delivery.status, state => state.status === 'failed', '原共享文件归属未核对');
  assert.equal(f.calls.start, 2);

  installedOwnershipProof = true;
  await f.restart();
  const repaired = await waitFor(delivery.status, state => state.executionId && state.executionId !== previous.executionId, '按 Git 证据定点返工');
  assert.equal(repaired.proposalId, started.proposalId);
  assert.equal(f.persistedRun(delivery.id).automaticDelivery.authorizationId, original.automaticDelivery.authorizationId);
  assert.equal(f.retryAdvice.at(-1).reviewIssueId, recoveryIssueId);
  assert.match(f.retryAdvice.at(-1).message, /刷新列表和统计/u);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 3 });

  Object.assign(f.executions.get(delivery.id).at(-1), { status: 'failed', active: false, candidateCommit: null,
    usage: { inputTokens: 0, outputTokens: 0 }, totalModelCalls: 0, modelCalls: [],
    workflow: { stage: 'coding', errorCode: 'worker_preparation_failed' }, recovery: { kind: 'verified_preparation_failure', unknownCallIds: [] } });
  await waitFor(delivery.status, state => state.status === 'failed', '已核对准备失败');
  await f.restart();
  const afterUnsent = await waitFor(delivery.status, state => state.executionId && state.executionId !== repaired.executionId, '恢复未发送的原返工');
  assert.equal(f.retryAdvice.at(-1).executionId, previous.executionId);
  assert.equal(f.persistedRun(delivery.id).automaticDelivery.authorizationId, original.automaticDelivery.authorizationId);

  settleReviewFailure(f.executions.get(delivery.id).at(-1), { workflow: { stage: 'review', errorCode: 'rework_no_progress' } });
  await waitFor(delivery.status, state => state.status === 'failed', '同一问题未关闭，保留回执');
  await f.restart();
  assert.equal((await delivery.status()).executionId, afterUnsent.executionId);
  assert.equal(f.calls.start, 4);
});

test('stop during recovery evidence checking keeps the original execution and prevents re-dispatch', async t => {
  let releaseInspection;
  const gate = new Promise(resolve => { releaseInspection = resolve; });
  const f = await fixture(t, { allowSameDevelopmentRetry: true, async getRetryEvidence(identity) {
    await gate;
    assert.equal(identity.assertAccess(), false);
    return reviewedRetryEvidence(identity);
  } });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '开发开始');
  settleReviewFailure(f.executions.get(delivery.id));
  try {
    await waitFor(delivery.status, state => state.canRequestStop, '正在核对返工依据');
    const stopped = await f.request(`${delivery.route}/automatic-delivery/stop`, {});
    assert.equal(stopped.status, 202);
  } finally { releaseInspection(); }
  const terminal = await waitFor(delivery.status, state => state.status === 'stopped', '终止自动返工');
  assert.equal(terminal.executionId, started.executionId);
  assert.equal(f.calls.start, 1);
});

test('automatic development can repair a different failed task and will not repeat the same scoped repair', async t => {
  const f = await fixture(t, { allowSameDevelopmentRetry: true, getRetryEvidence({ row, manifestHash }) {
    const failed = row.tasks.find(task => task.status === 'failed');
    return { executionId: row.id, manifestHash, tasks: [{ taskId: failed.id, reason: 'verified',
      sourceExecutionId: row.id, candidateCommit: failed.candidateCommit, historicalTaskStatus: 'failed',
      replayAvailable: false, fileCount: 1, reviewContinuationAvailable: true, reviewBlockingIssueIds: [recoveryIssueId] }] };
  } });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '开始开发');
  const original = f.persistedRun(delivery.id);
  const issue = { id: recoveryIssueId, severity: 'blocking', status: 'open' };
  const failedTask = id => ({ id, status: 'failed', candidateCommit: recoveryOwnerCommit, checks: { review: 'completed', issues: [issue] } });
  const pending = { id: 'delivery-notes', status: 'pending' };
  settleReviewFailure(f.executions.get(delivery.id), { tasks: [failedTask('foundation'), pending] });
  const first = await waitFor(delivery.status, state => state.executionId && state.executionId !== started.executionId, '续修首个任务');
  settleReviewFailure(f.executions.get(delivery.id).at(-1), { tasks: [failedTask('feature'), pending] });
  const second = await waitFor(delivery.status, state => state.executionId && state.executionId !== first.executionId, '单独续修另一个任务');
  settleReviewFailure(f.executions.get(delivery.id).at(-1), { tasks: [failedTask('feature'), pending] });
  const terminal = await waitFor(delivery.status, state => state.status === 'failed', '相同任务再次失败');
  assert.equal(terminal.executionId, second.executionId);
  const current = f.persistedRun(delivery.id);
  assert.equal(current.automaticDelivery.authorizationId, original.automaticDelivery.authorizationId);
  assert.deepEqual(current.automaticDelivery.automaticDevelopmentRepairs.map(item => JSON.parse(item.scope)),
    [['task_review', 'foundation'], ['task_review', 'feature']]);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 3 });
});

test('a verified previous scope supersedes an earlier task unnecessarily regenerated during targeted retry', async t => {
  let originalExecutionId;
  const f = await fixture(t, { allowSameDevelopmentRetry: true, getRetryEvidence({ row, manifestHash }) {
    if (row.id !== originalExecutionId) return { executionId: row.id, manifestHash, reviewedExecutionId: originalExecutionId,
      restoredScope: { executionId: originalExecutionId, taskId: 'feature', completedTaskIds: ['foundation'] } };
    return { executionId: row.id, manifestHash, tasks: [{ taskId: 'feature', reason: 'verified', sourceExecutionId: row.id,
      candidateCommit: recoveryOwnerCommit, historicalTaskStatus: 'failed', replayAvailable: false, fileCount: 1,
      reviewContinuationAvailable: true, reviewBlockingIssueIds: [recoveryIssueId] }] };
  } });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '开始开发');
  originalExecutionId = started.executionId;
  const stored = f.persistedRun(delivery.id);
  const issue = { id: recoveryIssueId, severity: 'blocking', status: 'open' };
  const failed = id => ({ id, status: 'failed', candidateCommit: recoveryOwnerCommit, checks: { review: 'completed', issues: [issue] } });
  settleReviewFailure(f.executions.get(delivery.id), { tasks: [failed('feature'), { id: 'delivery', status: 'pending' }] });
  const retry = await waitFor(delivery.status, state => state.executionId && state.executionId !== originalExecutionId, '返工执行');
  settleReviewFailure(f.executions.get(delivery.id).at(-1), { tasks: [failed('foundation'), { id: 'feature', status: 'pending' }] });
  await waitFor(delivery.status, state => state.executionId && ![originalExecutionId, retry.executionId].includes(state.executionId), '恢复原失败任务');
  assert.deepEqual(f.retryRestorations, [{ executionId: originalExecutionId, taskId: 'feature', preserveCompleted: true }]);
  assert.equal(f.persistedRun(delivery.id).automaticDelivery.authorizationId, stored.automaticDelivery.authorizationId);
});

test('a verified local interruption keeps its missing token usage while a new same-plan execution is authorized', async t => {
  const f = await fixture(t, { allowSameDevelopmentRetry: true });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '开发开始');
  const { body: { run } } = await f.request(delivery.route);
  const execution = f.executions.get(delivery.id);
  const missing = { id: randomUUID(), kind: 'model', role: 'coding', dispatched: true, requestState: 'completed',
    receiptConfirmed: false, receiptHash: null, usage: { inputTokens: null, outputTokens: null } };
  Object.assign(execution, { status: 'reconciliation_required', totalModelCalls: 1, modelCalls: [missing] });
  const interrupted = await waitFor(delivery.status, state => state.status === 'interrupted', '核对上一次开发');
  const route = `${delivery.route}/automatic-delivery/retry-development`;
  const input = { modelUsageConfirmed: true, executionId: started.executionId, planRevision: run.planRevision, updatedAt: interrupted.updatedAt };
  Object.assign(execution, { status: 'failed', active: false, recovery: { kind: 'verified_local_interruption', unknownCallIds: [randomUUID()] } });
  assert.equal((await delivery.status()).retryDevelopment, undefined);
  assert.equal((await f.request(route, input)).status, 409);
  execution.recovery.unknownCallIds = [missing.id];
  const eligible = await waitFor(delivery.status, state => state.retryDevelopment, '原本机运行已核对');
  assert.equal(eligible.retryDevelopment.unknownUsageCalls, 1);
  assert.equal(eligible.usageByStage.development.totalModelCalls, 1);
  assert.equal(eligible.usageByStage.development.usage.inputTokens, null);
  assert.equal((await f.request(route, { ...input, modelUsageConfirmed: false })).status, 400);
  assert.equal((await f.request(route, input)).status, 202);
  assert.equal((await f.request(route, input)).status, 409);
  const current = await waitFor(delivery.status, state => state.executionId && state.executionId !== started.executionId, '同版新开发开始');
  assert.equal(current.usageUncertain, true);
  assert.equal(current.downloadAvailable, false);
  const [old, fresh] = f.executions.get(delivery.id);
  assert.deepEqual(old.modelCalls, [missing]);
  assert.deepEqual(fresh.budget, old.budget);
  assert.equal(fresh.revision, old.revision);
});

test('same-plan retry distinguishes a proven unsent preparation failure from an interrupted zero-call projection', async t => {
  const f = await fixture(t, { allowSameDevelopmentRetry: true });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '首次开发开始');
  const execution = f.executions.get(delivery.id);
  Object.assign(execution, { status: 'reconciliation_required' });
  await waitFor(delivery.status, state => state.status === 'interrupted', '等待开发派发核对');
  Object.assign(execution, { status: 'failed', active: false, usage: { inputTokens: 0, outputTokens: 0 },
    workflow: { stage: 'coding', errorCode: 'worker_preparation_failed' } });
  assert.equal((await delivery.status()).recovery, undefined);

  execution.recovery = { kind: 'verified_preparation_failure', unknownCallIds: [] };
  const eligible = await waitFor(delivery.status, state => state.recovery?.action === 'development', '确认未发送调用');
  assert.equal(eligible.usageUncertain, false);
  assert.equal(eligible.usageByStage.development.totalModelCalls, 0);
  assert.match(eligible.message, /本次开发用量为 0/u);
  const route = `${delivery.route}/automatic-delivery/retry-from-failure`;
  const retry = { modelUsageConfirmed: true, revision: eligible.recovery.revision };
  assert.equal((await f.request(route, { ...retry, modelUsageConfirmed: false })).status, 400);
  assert.equal((await f.request(route, retry)).status, 202);
  const continued = await waitFor(delivery.status, state => state.executionId && state.executionId !== started.executionId, '同版开发重试');
  assert.equal(continued.proposalId, started.proposalId);
  assert.equal(continued.usageUncertain, false);
  assert.equal(f.calls.verification, 1);
});

test('failed automatic status refreshes diagnostics only from its exact current execution without rewriting history', async t => {
  const f = await fixture(t, { allowSameDevelopmentRetry: true });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.executionId, '首次开发开始');
  const execution = f.executions.get(delivery.id);
  const historical = 'Historical blocker pending review of a prior candidate';
  Object.assign(execution, { status: 'failed', active: false, failureHelp: { detail: historical } });
  await waitFor(delivery.status, state => state.status === 'failed', '失败开发已结束');
  const { body: { run: before } } = await f.request(delivery.route);
  assert.equal(before.automaticDelivery.message, historical);

  const detail = '任务 statistics。检查 BROWSER-DESKTOP-empty-completion。预期「0%」，实测「0」。';
  Object.assign(execution, { failureHelp: { detail }, workflow: { stage: 'testing' } });
  for (const override of [
    { active: true }, { current: false }, { status: 'reconciliation_required' }, { proposalId: randomUUID() },
    { revision: 'a'.repeat(64) }, { binding: { ...execution.binding, contextHash: 'f'.repeat(64) } },
  ]) {
    f.executions.set(delivery.id, { ...execution, ...override });
    assert.equal((await delivery.status()).message, historical, JSON.stringify(override));
  }
  f.executions.set(delivery.id, execution);
  const visible = await delivery.status();
  assert.equal(visible.status, 'failed');
  assert.equal(visible.stage, 'testing');
  assert.equal(visible.message, detail);
  assert.equal(visible.downloadAvailable, false);
  const { body: { run: after } } = await f.request(delivery.route);
  assert.deepEqual(after.automaticDelivery, before.automaticDelivery);
  assert.equal(f.calls.start, 1);
});

test('late accepted development recovers only the exact interrupted delivery in the read-only status', async t => {
  const f = await fixture(t, { allowSameDevelopmentRetry: true });
  const delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId, '首次开发开始');
  const execution = f.executions.get(delivery.id);
  const call = { id: randomUUID(), kind: 'model', role: 'coding', dispatched: true, requestState: 'unknown',
    receiptConfirmed: false, usage: { inputTokens: null, outputTokens: null } };
  Object.assign(execution, { status: 'reconciliation_required', totalModelCalls: 1, modelCalls: [call] });
  const interrupted = await waitFor(delivery.status, state => state.status === 'interrupted', '开发结果待核对');
  const { body: { run: before } } = await f.request(delivery.route);
  assert.equal(interrupted.usageUncertain, true);
  assert.equal(interrupted.downloadAvailable, false);

  const commit = 'a'.repeat(40);
  Object.assign(execution, { status: 'accepted', active: false, accepted: true, candidateCommit: commit, actions: { canDownload: true },
    modelCalls: [{ ...call, requestState: 'completed', receiptConfirmed: true, receiptHash: 'b'.repeat(64), usage }] });
  const invalidRows = [
    { status: 'reconciliation_required' }, { current: false }, { active: true }, { accepted: false }, { actions: { canDownload: false } },
    { id: randomUUID() }, { proposalId: randomUUID() }, { revision: 'd'.repeat(64) }, { candidateCommit: 'candidate' },
    { binding: { ...execution.binding, sourceGeneration: execution.binding.sourceGeneration + 1 } },
    { binding: { ...execution.binding, planRevision: 'e'.repeat(64) } },
    { binding: { ...execution.binding, contextHash: 'f'.repeat(64) } },
  ];
  for (const override of invalidRows) {
    f.executions.set(delivery.id, { ...execution, ...override });
    const state = await delivery.status();
    assert.equal(state.status, 'interrupted', JSON.stringify(override));
    assert.equal(state.downloadAvailable, false);
    assert.notEqual(state.candidateCommit, commit);
  }
  f.executions.set(delivery.id, execution);
  const complete = await delivery.status();
  assert.equal(complete.status, 'completed');
  assert.equal(complete.stage, 'delivery');
  assert.equal(complete.executionId, started.executionId);
  assert.equal(complete.candidateCommit, commit);
  assert.equal(complete.downloadAvailable, true);
  assert.equal(complete.usageUncertain, false);
  assert.equal(complete.usageByStage.development.uncertainRequests, 0);
  assert.equal(complete.retryDevelopment, undefined);
  assert.equal(complete.retryVerification, undefined);
  const { body: { run: after } } = await f.request(delivery.route);
  assert.deepEqual(after.automaticDelivery, before.automaticDelivery);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });
});

function engineeringReturnCase() {
  const priorPlan = structuredClone(engineeringDraft);
  priorPlan.tasks[0].id = 'foundation';
  priorPlan.tasks.push({ ...structuredClone(priorPlan.tasks[0]), id: 'integration', title: '资源集成', dependsOn: ['foundation'], writePaths: ['docs/integration.md'] });
  const newPlan = structuredClone(priorPlan);
  newPlan.title = '补齐可观察结果后的资源工程';
  newPlan.views[0].selectors[0].testId = 'resource-results';
  const badDefinition = structuredClone(definition);
  badDefinition.browser.steps[0].path = 'https://outside.invalid';
  const fixedDefinition = structuredClone(definition);
  fixedDefinition.browser.steps[1].testId = 'resource-results';
  fixedDefinition.taskScopes = ['foundation', 'integration'].map(taskId => ({ taskId, httpStepIds: ['read'], browserStepIds: ['see'] }));
  const diagnostic = 'R-001 的资源列表需要真实结果选择器。';
  return { priorPlan, newPlan, badDefinition, fixedDefinition, diagnostic };
}

test('a settled checklist failure returns to verified engineering repair under the original authorization', async t => {
  const { priorPlan, newPlan, badDefinition, fixedDefinition, diagnostic } = engineeringReturnCase();
  const f = await fixture(t, {
    engineeringMaxCalls: 3,
    engineeringRepairDiagnostic: run => run.engineeringPlan?.proposal.title === priorPlan.title ? diagnostic : '',
    engineeringFixture(attempt, request) {
      if (attempt === 1) return priorPlan;
      assert.equal(attempt, 2);
      assert.match(request.messages.at(-1).content, /资源列表需要真实结果选择器/u);
      return newPlan;
    },
    verificationDefinition: (_attempt, input) => input.engineeringContract.views[0].selectors[0].testId === 'resource-results' ? fixedDefinition : badDefinition,
  });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.executionId, '原授权自动返工后开发');
  const old = f.checkpoints.get('verification').runs.at(-1);
  const current = f.checkpoints.get('development').runs.at(-1);
  assert.equal(current.id, old.id);
  assert.equal(current.automaticDelivery.authorizationId, old.automaticDelivery.authorizationId);
  assert.equal(current.sourceRevision, old.sourceRevision);
  assert.deepEqual(current.approvals.spec, old.approvals.spec);
  assert.notEqual(current.planRevision, old.planRevision);
  assert.equal(current.revisionHistory.plan.at(-1).approvals.plan.revision, old.planRevision);
  assert.deepEqual(current.engineeringBudget, old.engineeringBudget);
  assert.equal(current.engineeringStartedAt, old.engineeringStartedAt);
  const { body: { proposals } } = await f.request(`${delivery.route}/verification-plans`);
  assert.ok(proposals.some(row => !row.current && row.status === 'failed' && row.receiptState === 'saved'
    && row.binding.planRevision === old.planRevision));
  assert.deepEqual(f.calls, { spec: 1, engineering: 2, verification: 2, start: 1 });
});

test('unchanged verified engineering defect stops automatic rerouting with remaining budget', async t => {
  const { priorPlan, newPlan, badDefinition, diagnostic } = engineeringReturnCase();
  const f = await fixture(t, {
    engineeringMaxCalls: 3, verificationDefinition: badDefinition,
    engineeringRepairDiagnostic: () => diagnostic,
    engineeringFixture(attempt) {
      assert.ok(attempt <= 2, 'no repeated engineering dispatch for the same confirmed defect');
      return attempt === 1 ? priorPlan : newPlan;
    },
  });
  const delivery = await f.start();
  const stopped = await waitFor(delivery.status, state => state.status === 'failed', '同一工程问题停止自动返工');
  assert.match(stopped.message, /仍缺少同一验收条件/u);
  assert.deepEqual(f.calls, { spec: 1, engineering: 2, verification: 2, start: 0 });
});

test('the owner can repair an older engineering plan using remaining calls and preserve its evidence', async t => {
  const { priorPlan, newPlan, badDefinition, fixedDefinition, diagnostic } = engineeringReturnCase();
  const f = await fixture(t, {
    engineeringMaxCalls: 2,
    // The additional selector readiness check became available after the automatic run stopped.
    engineeringRepairDiagnostic: run => run.engineeringPlan?.proposal.title === priorPlan.title
      && (run.automaticDelivery.status === 'failed' || run.automaticDelivery.engineeringRepairFrom) ? diagnostic : '',
    engineeringFixture(attempt, request) {
      if (attempt === 1) return priorPlan;
      assert.equal(attempt, 2);
      assert.match(request.messages.at(-1).content, /资源列表需要真实结果选择器/u);
      return newPlan;
    },
    verificationDefinition: (_attempt, input) => input.engineeringContract.views[0].selectors[0].testId === 'resource-results' ? fixedDefinition : badDefinition,
  });
  const delivery = await f.start(), route = `${delivery.route}/automatic-delivery/retry-verification`;
  const failed = await waitFor(delivery.status, state => state.status === 'failed' && state.retryVerification?.mode === 'plan', '旧计划待修复');
  const { body: { run: old } } = await f.request(delivery.route);
  const oldCalls = { ...f.calls };
  const { body: { proposals: oldRows } } = await f.request(`${delivery.route}/verification-plans`);
  const payload = { mode: 'plan', modelUsageConfirmed: true, planRevision: old.planRevision, updatedAt: failed.updatedAt };
  assert.equal((await f.request(route, { ...payload, modelUsageConfirmed: false })).status, 400);
  assert.equal((await f.request(route, { ...payload, planRevision: '0'.repeat(64) })).status, 409);
  assert.equal((await f.request(route, { ...payload, mode: undefined })).status, 409);
  assert.deepEqual(f.calls, oldCalls);
  const accepted = await f.request(route, payload);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  assert.equal(Object.hasOwn(accepted.body, 'engineeringRepairFrom'), false);
  assert.equal((await f.request(route, payload)).status, 409);
  await waitFor(delivery.status, state => state.executionId, '修复计划后的自动开发');
  const { body: { run: next } } = await f.request(delivery.route);
  const { body: { proposals: newRows } } = await f.request(`${delivery.route}/verification-plans`);
  assert.equal(next.id, old.id);
  assert.equal(next.sourceRevision, old.sourceRevision);
  assert.deepEqual(next.approvals.spec, old.approvals.spec);
  assert.notEqual(next.planRevision, old.planRevision);
  assert.equal(next.planVersion, old.planVersion + 1);
  assert.equal(next.revisionHistory.plan.at(-1).approvals.plan.revision, old.planRevision);
  assert.equal(next.engineeringStartedAt, old.engineeringStartedAt);
  assert.deepEqual(next.engineeringBudget, old.engineeringBudget);
  assert.deepEqual(next.engineeringHistory.slice(0, old.engineeringHistory.length), old.engineeringHistory);
  for (const row of oldRows) assert.ok(newRows.some(item => item.id === row.id && !item.current && item.receipt.sha256 === row.receipt.sha256));
  assert.deepEqual(f.calls, { spec: 1, engineering: 2, verification: oldCalls.verification + 1, start: 1 });
});

test('engineering repair is refused after the original model budget is exhausted', async t => {
  const invalid = structuredClone(definition);
  invalid.browser.steps[0].path = 'https://outside.invalid';
  const f = await fixture(t, { engineeringMaxCalls: 1, verificationDefinition: invalid,
    engineeringRepairDiagnostic: () => 'R-001 的资源列表需要真实结果选择器。' });
  const delivery = await f.start();
  const failed = await waitFor(delivery.status, state => state.status === 'failed', '工程预算耗尽');
  const { body: { run } } = await f.request(delivery.route);
  const calls = { ...f.calls };
  assert.notEqual(failed.retryVerification?.mode, 'plan');
  const refused = await f.request(`${delivery.route}/automatic-delivery/retry-verification`, {
    mode: 'plan', modelUsageConfirmed: true, planRevision: run.planRevision, updatedAt: failed.updatedAt,
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(refused.body.error, /原预算/u);
  assert.deepEqual(f.calls, calls);
});

test('a pre-dispatch restart rechecks the saved engineering response when the current evidence mapping is invalid', async t => {
  const { priorPlan, newPlan, fixedDefinition, diagnostic } = engineeringReturnCase();
  let upgraded = false;
  const f = await fixture(t, { engineeringMaxCalls: 2, engineeringFixture: priorPlan, verificationDefinition: fixedDefinition,
    engineeringRepairDiagnostic: run => upgraded && run.engineeringPlan?.proposal.title === priorPlan.title ? diagnostic : '',
    wrapVerificationService: service => ({ ...service, async list(identity) {
      const result = await service.list(identity);
      if (upgraded) return result;
      return { ...result, capabilities: { ...result.capabilities, canPropose: false, reason: '旧计划交接失败。' } };
    } }),
  });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.status === 'failed' && state.stage === 'verification', '旧计划交接停点');
  const before = f.persistedRun(delivery.id);
  assert.equal(f.calls.verification, 0);
  const projectId = before.projectId;
  const recoveryAttemptId = randomUUID();
  await f.restart({ async afterClose(directory) {
    const filename = path.join(directory, `${projectId}.json`);
    const project = JSON.parse(await readFile(filename, 'utf8'));
    const run = project.runs.find(item => item.id === before.id);
    const current = run.engineeringHistory[0];
    const receipt = JSON.stringify({ model: config.model, finishReason: 'stop', usage, content: JSON.stringify(newPlan) });
    const sha256 = createHash('sha256').update(receipt).digest('hex');
    await writeFile(path.join(directory, '.private', 'engineering-receipts', projectId, run.id, `${recoveryAttemptId}.json`), receipt);
    run.engineeringHistory = [{ ...current, id: recoveryAttemptId, status: 'failed', code: 'invalid_model_response',
      receipt: { id: recoveryAttemptId, sha256, bytes: Buffer.byteLength(receipt) } }, { ...current, attempt: 2 }];
    run.engineeringCalls = 2;
    run.automaticDelivery.status = 'running';
    await writeFile(filename, JSON.stringify(project));
    upgraded = true;
  } });
  await waitFor(delivery.status, state => state.executionId, '按原授权接续新计划的独立验收');
  const after = f.persistedRun(delivery.id);
  assert.deepEqual(after.approvals.spec, before.approvals.spec);
  assert.equal(after.automaticDelivery.authorizationId, before.automaticDelivery.authorizationId);
  assert.equal(after.revisionHistory.plan.at(-1).revision, before.planRevision);
  assert.equal(after.engineeringRevalidations.at(-1).attemptId, recoveryAttemptId);
  assert.equal(after.engineeringCalls, 2);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });
});

test('a saved joint definition can continue after repeated failures without a new test model call', async t => {
  const { browser, ...httpOnly } = definition;
  const f = await fixture(t, { verificationDefinition: httpOnly });
  const delivery = await f.start();
  const first = await waitFor(delivery.status, state => state.status === 'failed' && state.retryVerification, '第一轮清单失败');
  const { body: { run } } = await f.request(delivery.route);
  const action = `${delivery.route}/automatic-delivery/retry-verification`;
  const resume = updatedAt => f.request(action, { planRevision: run.planRevision, updatedAt, modelUsageConfirmed: true });
  assert.equal((await resume(first.updatedAt)).status, 202);
  const stalled = await waitFor(delivery.status, state => state.status === 'failed' && state.updatedAt !== first.updatedAt, '同一清单问题再次无进展');
  assert.equal(stalled.retryVerification.mode, 'generate');
  const definitions = `${delivery.route}/verification-plans`;
  const { body: { capabilities } } = await f.request(definitions);
  const { behaviorMappings, ...definitionFields } = definition;
  const manualDefinition = { ...definitionFields,
    behaviorCoverage: { requirements: approvedVerificationBehaviors(run.spec, run.engineeringPlan.proposal), mappings: behaviorMappings } };
  const saved = await f.request(`${definitions}/import`, { contractRevision: capabilities.contractRevision,
    proposal: manualDefinition, feedback: '已补上同一页面的实际结果断言。' });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const savedStatus = await delivery.status();
  assert.equal(savedStatus.retryVerification.mode, 'saved');
  const { recovery } = savedStatus;
  assert.equal(recovery.action, 'verification');
  assert.equal(recovery.stage, 'verification');
  assert.equal(recovery.requiresModelApproval, true);
  assert.equal(recovery.input, undefined);
  assert.equal(recovery.verificationKey, undefined);
  const claimRoute = `${delivery.route}/automatic-delivery/retry-from-failure`;
  const claim = { revision: recovery.revision, modelUsageConfirmed: true };
  assert.equal((await f.request(claimRoute, { revision: claim.revision })).status, 400);
  assert.equal((await f.request(claimRoute, { ...claim, modelUsageConfirmed: false })).status, 400);
  assert.equal((await f.request(claimRoute, { modelUsageConfirmed: true })).status, 400);

  const replacement = await f.request(`${definitions}/import`, { contractRevision: capabilities.contractRevision,
    proposal: { ...manualDefinition, name: '更新后的联合验收' }, feedback: '保留原断言并标记当前审阅选定的版本。' });
  assert.equal(replacement.status, 201, JSON.stringify(replacement.body));
  const latest = await delivery.status();
  assert.equal(latest.updatedAt, savedStatus.updatedAt);
  assert.equal(latest.retryVerification.mode, 'saved');
  assert.notEqual(latest.recovery.revision, claim.revision);
  assert.equal((await f.request(claimRoute, claim)).status, 409);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 4, start: 0 });

  const latestClaim = { ...claim, revision: latest.recovery.revision };
  const claims = await Promise.all([f.request(claimRoute, latestClaim), f.request(claimRoute, latestClaim)]);
  assert.deepEqual(claims.map(item => item.status).sort(), [202, 409], JSON.stringify(claims));
  const coding = await waitFor(delivery.status, state => state.executionId, '使用保存的清单编码');
  assert.equal(coding.proposalId, replacement.body.proposal.id);
  const { body: { proposals } } = await f.request(definitions);
  assert.equal(proposals.find(item => item.id === saved.body.proposal.id).status, 'draft');
  assert.equal(proposals.find(item => item.id === replacement.body.proposal.id).status, 'approved');
  assert.deepEqual(coding.usageByStage.verification, latest.usageByStage.verification);
  const { body: { run: after } } = await f.request(delivery.route);
  assert.equal(after.id, run.id);
  assert.deepEqual(after.approvals, run.approvals);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 4, start: 1 });
});

function stagedVerificationFixture() {
  const requirementIds = Array.from({ length: 16 }, (_, index) => 'R-' + String(index + 1).padStart(3, '0'));
  const largeSpec = { ...structuredClone(spec), requirements: requirementIds.map((id, index) => ({
    ...spec.requirements[0], id, title: '资源规则 ' + (index + 1), acceptance: [`成员打开资源列表后可查看资源 ${index + 1}。`],
  })) };
  const largeEngineering = structuredClone(engineeringDraft);
  for (const group of ['routes', 'views', 'tasks']) largeEngineering[group][0].requirementIds = requirementIds;
  largeEngineering.views[0].selectors.push({ testId: 'resource-item', role: 'listitem' });
  const httpStage = { version: definition.version, id: definition.id, name: definition.name, sessions: [],
    steps: [{ ...structuredClone(definition.steps[0]), requirementIds: requirementIds.slice(0, -1) }] };
  const resourceChecks = requirementIds.map((id, index) => browserStep(`see-resource-${index + 1}`, 'containsItem',
    { testId: 'resource-row', itemTestId: 'resource-item', value: `资源 ${index + 1}` }, [id]));
  const browser = { ...definition.browser, steps: [
    ...definition.browser.steps.map(step => ({ ...step, requirementIds })), ...resourceChecks,
  ] };
  const behaviorMappings = resourceChecks.map(step => browserMapping(`${step.requirementIds[0]}-B1`, ['open'], [step.id]));
  const browserProposal = { ...browser, behaviorMappings };
  const behaviorCoverage = { requirements: approvedVerificationBehaviors(largeSpec, largeEngineering), mappings: behaviorMappings };
  return { requirementIds, specFixture: largeSpec, engineeringFixture: largeEngineering, httpStage, browser, browserProposal, behaviorCoverage };
}

test('automatic delivery repairs the saved browser failure before dispatching a new model request', async t => {
  const { requirementIds, specFixture, engineeringFixture, httpStage, browser, behaviorCoverage } = stagedVerificationFixture();
  httpStage.steps[0].requirementIds = requirementIds;
  const invalidBrowser = { ...browser, steps: [browser.steps[0]] };
  const combined = { ...httpStage, browser, behaviorCoverage };
  const calls = { propose: 0, compile: 0, approve: 0 };
  let original, repaired;
  const f = await fixture(t, {
    specFixture, engineeringFixture,
    verificationFetch: attempt => modelResponse(attempt === 1 ? httpStage : invalidBrowser),
    wrapVerificationService: service => ({
      ...service,
      async propose(...args) {
        assert.ok(++calls.propose <= 2, 'the saved repair must precede any new model dispatch');
        return service.propose(...args);
      },
      async compileSavedBrowserFailure({ projectId, runId, proposalId }) {
        assert.equal(++calls.compile, 1);
        const { proposals } = await service.list({ projectId, runId });
        original = proposals.find(row => row.id === proposalId);
        assert.deepEqual([original.status, original.generationStage, original.receiptState, original.finishReason],
          ['failed', 'browser', 'saved', 'stop']);
        repaired = { ...original, status: 'draft', errorCode: undefined, current: true,
          proposal: combined, revision: contentRevision(combined), actions: { canApprove: true } };
        return { proposal: repaired };
      },
      async list(...args) {
        const result = await service.list(...args);
        return repaired ? { ...result, proposals: result.proposals.map(row => row.id === repaired.id ? repaired : row) } : result;
      },
      async approve(input) {
        assert.equal(++calls.approve, 1);
        assert.equal(input.proposalId, original.id);
        assert.equal(input.revision, repaired.revision);
        repaired = { ...repaired, status: 'approved', approved: true, actions: { canApprove: false } };
        return { proposal: repaired };
      },
    }),
  });
  const delivery = await f.start();
  const coding = await waitFor(delivery.status, state => state.stage === 'coding' && state.executionId, '原浏览器回执定点修复后自动开发');
  assert.equal(coding.proposalId, original.id);
  assert.equal(f.executions.get(delivery.id).revision, repaired.revision);
  const { body: { proposals } } = await f.request(`${delivery.route}/verification-plans`);
  assert.deepEqual(proposals.map(row => [row.generationStage, row.status]), [['http', 'draft'], ['browser', 'approved']]);
  assert.deepEqual(proposals[1].receipt, original.receipt);
  const before = f.checkpoints.get('verification').runs.at(-1);
  const after = f.checkpoints.get('development').runs.at(-1);
  assert.equal(after.automaticDelivery.authorizationId, before.automaticDelivery.authorizationId);
  assert.equal(after.planRevision, before.planRevision);
  assert.deepEqual(after.approvals, before.approvals);
  assert.deepEqual(calls, { propose: 2, compile: 1, approve: 1 });
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 2, start: 1 });
});

for (const restartBeforePublish of [false, true]) test(restartBeforePublish
  ? 'automatic delivery adopts a saved browser compilation after restart before its pointer was published'
  : 'automatic delivery follows a newer settled browser attempt and can compile its earlier receipt', async t => {
  const { requirementIds, specFixture, engineeringFixture, httpStage, browser, behaviorCoverage } = stagedVerificationFixture();
  httpStage.steps[0].requirementIds = requirementIds;
  const invalidBrowser = { ...browser, steps: [browser.steps[0]] };
  const combined = { ...httpStage, browser, behaviorCoverage };
  let newer, original, repaired;
  const attemptedCompilations = [];
  const f = await fixture(t, {
    specFixture, engineeringFixture,
    verificationFetch(attempt) {
      assert.ok(attempt <= 4, 'recovery must not dispatch a new model request');
      return modelResponse(attempt === 1 ? httpStage : invalidBrowser);
    },
    wrapVerificationService: service => ({
      ...service,
      async compileSavedBrowserFailure({ projectId, runId, proposalId }) {
        attemptedCompilations.push(proposalId);
        if (!newer) return null;
        assert.equal(proposalId, newer.id);
        const { proposals } = await service.list({ projectId, runId });
        assert.equal(proposals.at(-1).receiptState, 'saved');
        original = proposals.find(row => row.id === proposals.find(item => item.id === newer.repairOf).repairOf);
        assert.equal(original.status, 'failed');
        repaired = { ...original, status: 'draft', errorCode: undefined, current: true,
          proposal: combined, revision: contentRevision(combined), actions: { canApprove: true }, compiledBrowserCheckpointId: newer.id };
        if (restartBeforePublish) throw new HttpError(409, '夹具中断了清单指针保存。');
        return { proposal: repaired };
      },
      async list(...args) {
        const result = await service.list(...args);
        return repaired ? { ...result, proposals: result.proposals.map(row => row.id === repaired.id ? repaired : row) } : result;
      },
      async approve(input) {
        assert.equal(input.proposalId, original.id);
        assert.equal(input.revision, repaired.revision);
        repaired = { ...repaired, status: 'approved', approved: true, actions: { canApprove: false } };
        return { proposal: repaired };
      },
    }),
  });
  const delivery = await f.start();
  const failed = await waitFor(delivery.status, state => state.stage === 'verification' && state.status === 'failed', '重复浏览器问题停止');
  const list = `${delivery.route}/verification-plans`;
  const { body: { capabilities } } = await f.request(list);
  const manual = await f.request(`${list}/propose`, { contractRevision: capabilities.contractRevision });
  assert.equal(manual.status, 202, JSON.stringify(manual.body));
  newer = await waitFor(async () => (await f.request(list)).body.proposals.at(-1), row => row.status === 'failed', '后续独立浏览器提案');
  assert.equal(newer.id, manual.body.proposal.id);
  assert.equal(newer.repairOf, failed.proposalId);
  const current = await delivery.status();
  assert.equal(current.proposalId, failed.proposalId);
  const claim = await f.request(`${delivery.route}/automatic-delivery/retry-verification`, {
    planRevision: newer.binding.planRevision, updatedAt: current.updatedAt, modelUsageConfirmed: true,
  });
  assert.equal(claim.status, 202, JSON.stringify(claim.body));
  const continuation = f.checkpoints.get('verification-continued').runs.at(-1).automaticDelivery;
  assert.equal(continuation.proposalId, failed.proposalId);
  if (restartBeforePublish) {
    await waitFor(delivery.status, state => state.status === 'failed' && state.message === '夹具中断了清单指针保存。', '编译草案已保存');
    await f.restart({ checkpoint: 'verification-continued' });
  }
  const coding = await waitFor(delivery.status, state => state.stage === 'coding' && state.executionId, '沿原回执批准清单并开发');
  const { body: { proposals } } = await f.request(list);
  assert.deepEqual(attemptedCompilations, [original.id, failed.proposalId, newer.id]);
  assert.equal(coding.proposalId, original.id);
  assert.equal(f.checkpoints.get('development').runs.at(-1).automaticDelivery.authorizationId, continuation.authorizationId);
  assert.equal(f.executions.get(delivery.id).revision, repaired.revision);
  assert.deepEqual(proposals.find(row => row.id === original.id).receipt, original.receipt);
  assert.equal(proposals.at(-1).status, 'failed');
  assert.deepEqual(proposals.at(-1).receipt, newer.receipt);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 4, start: 1 });
});

test('automatic delivery recognizes a repeated browser scope defect after step renumbering', async t => {
  const { requirementIds, specFixture, engineeringFixture, httpStage } = stagedVerificationFixture();
  httpStage.steps[0].requirementIds = requirementIds;
  const invalidBrowser = { ...definition.browser, steps: [{ ...definition.browser.steps[0], requirementIds }] };
  const f = await fixture(t, {
    specFixture, engineeringFixture,
    verificationFetch(attempt) {
      assert.ok(attempt <= 3, 'renumbering a repeated defect must not dispatch a new model request');
      return modelResponse(attempt === 1 ? httpStage : invalidBrowser);
    },
    wrapVerificationService: service => ({
      ...service,
      async list(...args) {
        const result = await service.list(...args);
        return { ...result, proposals: result.proposals.map(row => {
          if (row.status !== 'failed' || row.generationStage !== 'browser') return row;
          const taskId = 'task-board', requirementId = 'R-002', checkId = row.attempt === 2 ? 's54' : 's48';
          return { ...row, compilationFailure: { kind: 'task_scope', message: `任务 ${taskId} 不能使用断言 ${checkId}。`,
            missing: [{ taskId, requirementId, modality: 'browser' }], blockedPrefixes: [{ taskId, requirementId, checkId,
              stepId: row.attempt === 2 ? 's42' : 's39', requirementIds: ['R-003'], ownerTaskId: 'task-drag', method: 'PATCH', path: '/api/resources/:id' }] } };
        }) };
      },
    }),
  });
  const delivery = await f.start();
  const failure = await waitFor(delivery.status, state => state.status === 'failed', '重复浏览器缺口识别');
  assert.match(failure.message, /s48.*同一问题/u);
  assert.doesNotMatch(failure.message, /s54/u);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 3, start: 0 });
});

test('automatic repair rebuilds HTTP after the same authenticated supplement gap repeats', async t => {
  const { requirementIds, specFixture, engineeringFixture, httpStage, browserProposal } = stagedVerificationFixture();
  const last = requirementIds.at(-1);
  const entry = engineeringFixture.tasks[0];
  entry.writePaths.push('public/index.html');
  entry.outputs = ['src/app.mjs provides GET /api/resources and DELETE /api/resources/:id'];
  entry.workflowModule = { group: '资源管理', name: '资源入口' };
  engineeringFixture.tasks.push({ ...structuredClone(entry), id: 'task-delivery', title: '资源验收',
    workflowModule: { group: '交付验收', name: '资源验收' }, dependsOn: [entry.id], requirementIds: [last],
    writePaths: ['README.md'], inputs: ['资源接口和页面'], outputs: ['资源项目运行说明'], acceptance: ['可查看资源列表'] });
  engineeringFixture.routes.push({ id: 'route-remove', method: 'DELETE', path: '/api/resources/:id',
    roles: ['ROLE-001'], request: '指定资源编号', response: '返回删除结果', errors: [], requirementIds: [requirementIds[0], last] });
  const ineffective = { sessions: [], steps: [{ ...structuredClone(httpStage.steps[0]), id: 'extra', requirementIds: [last],
    request: { id: 'extra-read', method: 'GET', path: '/api/resources', assertions: [{ id: 'extra-status', op: 'status', value: 200 }] } }] };
  const corrected = { ...httpStage, steps: [...httpStage.steps, { id: 'remove', type: 'request', dependsOn: [], requirementIds: [last],
    request: { id: 'delete-resource', method: 'DELETE', path: '/api/resources/1', assertions: [{ id: 'delete-status', op: 'status', value: 204 }] } }] };
  const outputs = [httpStage, ineffective, ineffective, corrected, browserProposal], sent = [];
  const f = await fixture(t, { specFixture, engineeringFixture, verificationFetch(attempt, _url, { body }) {
    sent.push(JSON.parse(JSON.parse(body).messages[1].content));
    assert.ok(attempt <= outputs.length, 'all accepted coverage must stop dispatching verification requests');
    return modelResponse(outputs[attempt - 1]);
  } });
  const delivery = await f.start();
  const state = await waitFor(delivery.status, item => item.executionId, '重建接口清单后自动开始开发');
  const { body: { run } } = await f.request(delivery.route);
  const { body: { proposals: rows } } = await f.request(`${delivery.route}/verification-plans`);
  assert.equal(run.dependencyExecution, true);
  assert.deepEqual(rows.map(row => [row.generationStage, row.status, row.receiptState]), [
    ['http', 'draft', 'saved'], ['http-supplement', 'failed', 'saved'], ['http-supplement', 'failed', 'saved'],
    ['http', 'draft', 'saved'], ['browser', 'approved', 'saved'],
  ]);
  assert.equal(rows[3].agentRole, 'verification_repair');
  assert.equal(rows[3].repairOf, rows[2].id);
  assert.deepEqual(sent[2].previousHttp, rows[0].proposal);
  assert.equal(sent[3].previousHttp, undefined);
  assert.match(sent[3].retryFeedback, /DELETE \/api\/resources\/:parameter/u);
  assert.match(sent[3].retryFeedback, /同一接口草案的两次补充/u);
  assert.deepEqual(sent[3].repair, { fromProposalId: rows[2].id, proposal: null });
  assert.deepEqual(rows[4].proposal.taskScopes.map(scope => scope.taskId), run.tasks.map(task => task.id));
  assert.equal(state.proposalId, rows[4].id);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: outputs.length, start: 1 });
});

test('staged HTTP stops on alternating diagnoses and keeps failed receipt contents private', async t => {
  const { requirementIds, specFixture, engineeringFixture, httpStage } = stagedVerificationFixture();
  httpStage.steps[0].requirementIds = requirementIds;
  const privateTitle = 'SYNTHETIC-PRIVATE-PROPOSAL-TITLE';
  const privateMalformed = 'SYNTHETIC-PRIVATE-MALFORMED-PROPOSAL';
  const invalid = { ...httpStage, name: privateTitle, limits: { ...HTTP_LIMITS } };
  const requests = [];
  const f = await fixture(t, { specFixture, engineeringFixture, verificationFetch(attempt, _url, { body }) {
    const [system, user] = JSON.parse(body).messages;
    requests.push({ prompt: system.content, context: JSON.parse(user.content) });
    if (attempt !== 2) return modelResponse(invalid);
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content: `{"name":"${privateMalformed}",}` } }],
      usage: { prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens },
    });
  } });
  const delivery = await f.start();
  const failed = await waitFor(delivery.status, state => state.status === 'failed', 'HTTP 阶段三次校验失败');
  const base = `${delivery.route}/verification-plans`;
  const { body: { proposals } } = await f.request(base);
  assert.equal(proposals.length, 3);
  assert.ok(proposals.every(item => item.generationStage === 'http' && item.status === 'failed' && item.receiptState === 'saved'));
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 3, start: 0 });
  assert.equal(failed.stage, 'verification');
  assert.equal(failed.proposalId, proposals.at(-1).id);
  assert.match(failed.message, /limits/u);
  assert.match(failed.message, /timeoutMs.*requestTimeoutMs/u);
  assert.match(failed.message, /再次|同一|循环|无进展|仍未解决/u);
  for (const { prompt } of requests) assert.equal(prompt.includes(JSON.stringify(HTTP_LIMITS)), false);
  assert.match(requests[1].context.retryFeedback, /limits/u);
  assert.match(requests[1].context.retryFeedback, /timeoutMs.*requestTimeoutMs/u);
  assert.match(requests[2].context.retryFeedback, /JSON/u);

  const endpoint = proposal => `${base}/${proposal.id}/repair-draft`;
  const latest = await f.request(endpoint(proposals.at(-1)));
  assert.equal(latest.status, 200, JSON.stringify(latest.body));
  assert.equal(latest.body.proposalId, proposals.at(-1).id);
  assert.equal(latest.body.diagnostic.field, 'limits');
  assert.equal(latest.body.diagnostic.canLoad, false);
  assert.deepEqual(latest.body.diagnostic.missing, []);
  assert.equal(Object.hasOwn(latest.body, 'draft'), false);
  assert.equal(Object.hasOwn(latest.body.diagnostic, 'suggestedRepair'), false);
  assert.match(latest.body.diagnostic.message, /timeoutMs.*requestTimeoutMs/u);
  const malformed = await f.request(endpoint(proposals[1]));
  assert.equal(malformed.status, 200, JSON.stringify(malformed.body));
  assert.equal(malformed.body.diagnostic.canLoad, false);
  assert.equal(Object.hasOwn(malformed.body, 'draft'), false);
  assert.match(malformed.body.diagnostic.message, /JSON|清单对象/u);
  const edit = await f.request(`${endpoint(proposals.at(-1))}?edit=1`);
  assert.equal(edit.status, 409);
  const visible = JSON.stringify([failed, proposals, latest.body, malformed.body, edit.body]);
  for (const value of [privateTitle, privateMalformed, config.apiKey]) assert.equal(visible.includes(value), false);
  const sent = JSON.stringify(requests);
  assert.equal(sent.includes(privateMalformed), false);
  assert.equal(sent.includes(config.apiKey), false);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 3, start: 0 });
});

test('distinct checklist diagnostics can require more than five model calls before all stages pass', async t => {
  const { requirementIds, specFixture, engineeringFixture, httpStage, browserProposal } = stagedVerificationFixture();
  const invalid = { ...structuredClone(httpStage), limits: { ...HTTP_LIMITS } };
  const missingRequirement = structuredClone(httpStage);
  missingRequirement.steps[0].requirementIds = [];
  const badMethod = structuredClone(httpStage);
  badMethod.steps[0].request.method = 'INVALID';
  const unrelatedRoute = structuredClone(httpStage);
  unrelatedRoute.steps[0].request.path = '/unrelated';
  const additions = { sessions: [], steps: [{
    ...structuredClone(definition.steps[0]), id: 'later-read', dependsOn: ['read'],
    requirementIds: [requirementIds.at(-1)], request: {
      ...structuredClone(definition.steps[0].request), id: 'later-request', assertions: [{ id: 'later-status', op: 'status', value: 200 }],
    },
  }] };
  const requests = [];
  const outputs = [invalid, missingRequirement, badMethod, unrelatedRoute, httpStage, additions, browserProposal];
  const f = await fixture(t, { specFixture, engineeringFixture, verificationFetch(attempt, _url, { body }) {
    const [system, user] = JSON.parse(body).messages;
    requests.push({ prompt: system.content, context: JSON.parse(user.content) });
    assert.ok(attempt <= outputs.length, 'a completed checklist must not dispatch another model request');
    return modelResponse(outputs[attempt - 1]);
  } });
  const delivery = await f.start();
  const state = await waitFor(delivery.status, item => item.stage === 'coding' && item.executionId, '修复清单后继续同版编码');
  const { body: { run } } = await f.request(delivery.route);
  const { body: { proposals: rows } } = await f.request(`${delivery.route}/verification-plans`);
  assert.deepEqual(rows.map(row => [row.generationStage, row.status, row.receiptState]), [
    ...Array.from({ length: 4 }, () => ['http', 'failed', 'saved']),
    ['http', 'draft', 'saved'], ['http-supplement', 'draft', 'saved'], ['browser', 'approved', 'saved'],
  ]);
  assert.ok(rows.slice(0, -1).every(row => !row.approved));
  assert.deepEqual(rows.slice(1, 5).map(row => [row.agentRole, row.repairOf]),
    rows.slice(0, 4).map(row => ['verification_repair', row.id]));
  assert.deepEqual(requests[1].context.repair, { fromProposalId: rows[0].id, proposal: invalid });
  assert.match(requests[1].context.retryFeedback, /limits.*timeoutMs.*requestTimeoutMs/u);
  assert.match(requests[1].prompt, /清单(?:修订|修复)\s*Agent/u);
  assert.equal(requests.filter(row => row.context.repair).length, 4);
  assert.deepEqual(rows[4].proposal.steps, httpStage.steps);
  assert.deepEqual(requests[5].context.previousHttp.steps, httpStage.steps);
  assert.deepEqual(rows.at(-1).proposal.behaviorCoverage.mappings, browserProposal.behaviorMappings);
  assert.equal(new Set(browserProposal.behaviorMappings.flatMap(mapping => mapping.assertionStepIds)).size, requirementIds.length);
  assert.equal(state.proposalId, rows.at(-1).id);
  assert.ok(rows.every(row => row.binding.runId === run.id && row.binding.specRevision === run.specRevision
    && row.binding.planRevision === run.planRevision && row.executed === false));
  assert.equal(state.usageByStage.verification.totalModelCalls, 7);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 7, start: 1 });
});

test('a replacement repair that also disconnects parks both unknown receipts without a paid resend', async t => {
  const { specFixture, engineeringFixture, httpStage } = stagedVerificationFixture();
  const f = await fixture(t, { specFixture, engineeringFixture, verificationFetch(attempt) {
    if (attempt === 1) return modelResponse({ ...httpStage, limits: { ...HTTP_LIMITS } });
    throw new Error('synthetic provider disconnect after dispatch');
  } });
  const delivery = await f.start();
  const state = await waitFor(delivery.status, item => item.status === 'interrupted', '修复 Agent 回执待核对');
  const { body: { proposals: rows } } = await f.request(`${delivery.route}/verification-plans`);
  assert.equal(state.usageUncertain, true);
  assert.equal(state.retryVerification?.mode, 'replace_interrupted');
  assert.equal(state.retryVerification?.agentRole, 'verification_repair');
  assert.match(state.message, /第 1 次/u);
  assert.match(state.message, /第 2 次/u);
  assert.match(state.message, /传输中断/u);
  assert.match(state.message, /未收到完整回执/u);
  assert.deepEqual(rows.map(row => row.status), ['failed', 'reconciliation_required']);
  assert.equal(rows[1].agentRole, 'verification_repair');
  assert.equal(rows[1].repairOf, rows[0].id);
  assert.equal(rows[1].dispatched, true);
  assert.deepEqual(rows[1].usage, { inputTokens: null, outputTokens: null });
  await delay(350);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 2, start: 0 });

  const action = `${delivery.route}/automatic-delivery/retry-verification`;
  const input = { mode: 'replace_interrupted', modelUsageConfirmed: true, planRevision: rows[1].binding.planRevision, updatedAt: state.updatedAt };
  const replacement = await f.request(action, input);
  assert.equal(replacement.status, 202, JSON.stringify(replacement.body));
  const parked = await waitFor(delivery.status, next => next.status === 'interrupted' && next.proposalId !== rows[1].id, '新修复请求回执待核对');
  const { body: { proposals: continued } } = await f.request(`${delivery.route}/verification-plans`);
  assert.deepEqual(continued.map(row => row.status), ['failed', 'reconciliation_required', 'reconciliation_required']);
  assert.equal(continued[2].repairOf, rows[0].id);
  assert.equal(continued[2].supersedesUnconfirmed, rows[1].id);
  assert.deepEqual(f.verificationActivity(delivery.id), continued.map((row, index) => [row.id, Number(index === 2)]));
  assert.ok(continued.slice(1).every(row => row.dispatched && row.receiptState === 'not_received'
    && row.usage.inputTokens === null && row.usage.outputTokens === null));
  assert.equal(parked.usageByStage.verification.uncertainRequests, 2);
  assert.equal(parked.usageByStage.verification.totalModelCalls, null);
  assert.equal((await f.request(action, input)).status, 409);
  await delay(350);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 3, start: 0 });
});

for (const interruption of ['transport_error', 'model_timeout']) test(`an authorized replacement after ${interruption} preserves the unknown receipt and continues the original staged plan`, async t => {
  const { requirementIds, specFixture, engineeringFixture, httpStage, browserProposal } = stagedVerificationFixture();
  const [owned] = requirementIds, missing = requirementIds.at(-1);
  const entry = engineeringFixture.tasks[0];
  entry.writePaths.push('public/index.html');
  entry.outputs = ['src/app.mjs provides GET /api/resources and DELETE /api/resources/:id'];
  entry.workflowModule = { group: '资源管理', name: '资源入口' };
  engineeringFixture.tasks.push({ ...structuredClone(entry), id: 'task-delivery', title: '资源验收',
    workflowModule: { group: '交付验收', name: '资源验收' }, dependsOn: [entry.id], requirementIds: [missing],
    writePaths: ['README.md'], inputs: ['资源接口和页面'], outputs: ['资源项目运行说明'], acceptance: ['可查看资源列表'] });
  engineeringFixture.routes.push({ id: 'route-remove', method: 'DELETE', path: '/api/resources/:id',
    roles: ['ROLE-001'], request: '指定资源编号', response: '返回删除结果', errors: [], requirementIds: [owned] });
  const supplement = { sessions: [], steps: [{ ...structuredClone(httpStage.steps[0]), id: 'extra', requirementIds: [missing],
    request: { id: 'extra-read', method: 'GET', path: '/api/resources', assertions: [{ id: 'extra-status', op: 'status', value: 200 }] } }] };
  const corrected = { ...httpStage, steps: [...httpStage.steps, ...supplement.steps,
    { id: 'remove', type: 'request', dependsOn: [], requirementIds: [owned], request: {
      id: 'delete-resource', method: 'DELETE', path: '/api/resources/1', assertions: [{ id: 'delete-status', op: 'status', value: 204 }],
    } }] };
  const sent = [];
  const outputs = [httpStage, supplement, null, corrected, browserProposal];
  const f = await fixture(t, { specFixture, engineeringFixture, verificationTimeoutMs: interruption === 'model_timeout' ? 500 : undefined,
    verificationFetch(attempt, _url, { body, signal }) {
    sent.push(JSON.parse(JSON.parse(body).messages[1].content));
    assert.ok(attempt <= outputs.length, 'complete same-version evidence must stop verification dispatch');
    if (attempt === 3) {
      if (interruption === 'transport_error') throw new Error('synthetic provider disconnect after dispatch');
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    return modelResponse(outputs[attempt - 1]);
  } });
  const delivery = await f.start();
  const list = `${delivery.route}/verification-plans`;
  const action = `${delivery.route}/automatic-delivery/retry-verification`;
  const { proposalId } = await waitFor(delivery.status, state => state.status === 'interrupted', '原修复请求回执待核对');
  const { body: { proposals: original } } = await f.request(list);
  const { body: { run: frozen } } = await f.request(delivery.route);
  assert.deepEqual(original.map(row => [row.generationStage, row.status]), [
    ['http', 'draft'], ['http-supplement', 'failed'], ['http', 'reconciliation_required'],
  ]);
  assert.equal(original[2].id, proposalId);
  assert.equal(original[2].repairOf, original[1].id);
  assert.equal(original[2].errorCode, interruption);
  assert.deepEqual(f.verificationActivity(delivery.id), original.map((row, index) => [row.id, Number(index === 2)]));

  await f.restart();
  const waiting = await delivery.status();
  assert.equal(waiting.status, 'interrupted');
  assert.equal(waiting.retryVerification?.mode, 'replace_interrupted');
  assert.equal(waiting.retryVerification?.agentRole, 'verification_repair');
  assert.match(waiting.message, /DELETE \/api\/resources\/:parameter/u);
  assert.match(waiting.message, interruption === 'model_timeout' ? /达到模型时限/u : /传输中断/u);
  const input = { mode: 'replace_interrupted', modelUsageConfirmed: true, planRevision: frozen.planRevision, updatedAt: waiting.updatedAt };
  assert.equal((await f.request(action, { ...input, modelUsageConfirmed: false })).status, 400);
  assert.equal((await f.request(action, { ...input, planRevision: '0'.repeat(64) })).status, 409);
  assert.equal((await f.request(action, { ...input, updatedAt: new Date(0).toISOString() })).status, 409);
  await delay(350);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 3, start: 0 });

  const concurrent = await Promise.all([f.request(action, input), f.request(action, input)]);
  assert.deepEqual(concurrent.map(result => result.status).sort((a, b) => a - b), [202, 409], JSON.stringify(concurrent));
  const development = await waitFor(delivery.status, state => state.stage === 'coding' && state.executionId, '同版清单修复后进入开发');
  const { body: { proposals: continued } } = await f.request(list);
  const { body: { run: resumed } } = await f.request(delivery.route);
  assert.equal(resumed.id, frozen.id);
  assert.equal(resumed.sourceRevision, frozen.sourceRevision);
  assert.equal(resumed.specRevision, frozen.specRevision);
  assert.equal(resumed.planRevision, frozen.planRevision);
  assert.deepEqual(resumed.approvals, frozen.approvals);
  assert.deepEqual(continued.map(row => [row.generationStage, row.status, row.receiptState]), [
    ['http', 'draft', 'saved'], ['http-supplement', 'failed', 'saved'], ['http', 'reconciliation_required', 'not_received'],
    ['http', 'draft', 'saved'], ['browser', 'approved', 'saved'],
  ]);
  assert.deepEqual(continued.slice(0, 2).map(row => row.receipt), original.slice(0, 2).map(row => row.receipt));
  assert.ok(continued.slice(0, 2).every(row => row.receipt?.sha256));
  assert.deepEqual(continued[2].usage, original[2].usage);
  assert.equal(continued[2].dispatched, true);
  assert.equal(continued[2].receipt, null);
  assert.deepEqual(f.verificationActivity(delivery.id), continued.map(row => [row.id, 0]));
  assert.equal(continued[3].supersedesUnconfirmed, original[2].id);
  assert.equal(continued[3].agentRole, 'verification_repair');
  assert.equal(continued[3].repairOf, original[1].id);
  assert.equal(sent[3].repair?.fromProposalId, original[1].id);
  assert.match(sent[3].retryFeedback, /DELETE \/api\/resources\/:parameter/u);
  assert.deepEqual(continued[4].proposal.taskScopes.map(scope => scope.taskId), frozen.tasks.map(task => task.id));
  assert.equal(development.proposalId, continued[4].id);
  assert.equal(development.downloadAvailable, false);
  const execution = f.executions.get(delivery.id);
  assert.equal(execution.revision, continued[4].revision);
  Object.assign(execution, { status: 'accepted', active: false, accepted: true, candidateCommit: 'a'.repeat(40), actions: { canDownload: true } });
  const delivered = await waitFor(delivery.status, state => state.status === 'completed', '原计划同版模拟交付');
  assert.equal(delivered.downloadAvailable, true);
  assert.equal(delivered.usageByStage.verification.uncertainRequests, 1);
  assert.equal(delivered.usageByStage.verification.totalModelCalls, null);
  assert.deepEqual(delivered.usageByStage.verification.observedUsage, { inputTokens: usage.inputTokens * 4, outputTokens: usage.outputTokens * 4 });
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 5, start: 1 });
});

test('automatic checklist repair stops at the same substantive error even when the response text changes', async t => {
  const { specFixture, engineeringFixture, httpStage } = stagedVerificationFixture();
  const f = await fixture(t, { specFixture, engineeringFixture,
    verificationFetch: attempt => modelResponse({ ...httpStage, name: `接口验收清单 ${attempt}`, limits: { ...HTTP_LIMITS } }),
  });
  const delivery = await f.start();
  const state = await waitFor(delivery.status, item => item.status === 'failed' && item.retryVerification, '清单修复无进展');
  assert.match(state.message, /limits/u);
  assert.match(state.message, /同一|无进展|仍未解决/u);
  assert.doesNotMatch(state.message, /预算|授权次数/u);
  assert.equal(state.retryVerification.mode, 'generate');
  assert.equal(state.retryVerification.agentRole, 'verification_repair');
  const { body: { proposals: rows } } = await f.request(`${delivery.route}/verification-plans`);
  assert.deepEqual(rows.map(row => [row.status, row.agentRole, row.repairOf]), [
    ['failed', undefined, undefined], ['failed', 'verification_repair', rows[0].id],
  ]);
  await delay(350);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 2, start: 0 });
});

test('automatic delivery resumes a settled partial HTTP draft and completes all stages without importing or editing it', async t => {
  const { requirementIds, specFixture, engineeringFixture, httpStage, browserProposal } = stagedVerificationFixture();
  const additions = { sessions: [], steps: [{
    ...structuredClone(definition.steps[0]), id: 'later-read', dependsOn: ['read'],
    requirementIds: [requirementIds.at(-1)], request: { ...definition.steps[0].request, id: 'later-request' },
  }] };
  const f = await fixture(t, { specFixture, engineeringFixture, pauseAfterFirstVerificationStage: true,
    verificationDefinition: (call, input) => {
      assert.equal(input.generationStage, ['http', 'http-supplement', 'browser'][call - 1]);
      if (call === 2) assert.deepEqual(input.previousHttp.steps, httpStage.steps);
      return [httpStage, additions, browserProposal][call - 1];
    },
  });
  const started = await f.start();
  await waitFor(started.status, state => state.status === 'failed', '夹具提交第一阶段');
  const settled = (await f.request(started.route + '/verification-plans')).body.proposals;
  assert.equal(settled.length, 1);
  assert.equal(settled[0].generationStage, 'http');
  assert.equal(settled[0].nextGenerationStage, 'http-supplement');
  assert.deepEqual(settled[0].missingHttpRequirementIds, [requirementIds.at(-1)]);
  assert.equal(settled[0].receiptState, 'saved');
  assert.equal(settled[0].actions.canApprove, false);
  assert.equal(f.calls.start, 0);
  await f.restart({ checkpoint: 'first-verification-stage' });
  await waitFor(started.status, state => !!state.executionId, '恢复并完成同运行三阶段');
  const rows = (await f.request(started.route + '/verification-plans')).body.proposals;
  assert.equal(rows[0].id, settled[0].id);
  assert.equal(rows[0].revision, settled[0].revision);
  assert.deepEqual(rows.map(row => [row.generationStage, row.origin, row.receiptState, row.status]),
    [['http', 'model', 'saved', 'draft'], ['http-supplement', 'model', 'saved', 'draft'], ['browser', 'model', 'saved', 'approved']]);
  assert.deepEqual(rows[2].proposal.steps, rows[1].proposal.steps);
  assert.equal(rows[2].history.some(entry => ['imported', 'revised'].includes(entry.status)), false);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 3, start: 1 });
});

test('a restarted legacy verification authorization pauses before using the new continuation contract', async t => {
  const { requirementIds, specFixture, engineeringFixture, httpStage, browserProposal } = stagedVerificationFixture();
  httpStage.steps[0].requirementIds = requirementIds;
  const f = await fixture(t, { specFixture, engineeringFixture, pauseAfterFirstVerificationStage: true,
    verificationDefinition: (call, input) => {
      assert.equal(input.generationStage, call === 1 ? 'http' : 'browser');
      return call === 1 ? httpStage : browserProposal;
    },
  });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.status === 'failed', '已保存第一阶段清单');
  const checkpoint = f.checkpoints.get('first-verification-stage').runs.find(run => run.id === delivery.id);
  delete checkpoint.automaticDelivery.verificationConsent;
  checkpoint.automaticDelivery.verificationRepairAllowance = 2;
  checkpoint.automaticDelivery.verificationRework = { attemptLimit: 3, additionalAttempts: 0 };
  const proposalId = checkpoint.automaticDelivery.proposalId;
  await f.restart({ checkpoint: 'first-verification-stage' });
  const paused = await waitFor(delivery.status, state => state.status === 'failed' && state.retryVerification, '旧授权核对');
  assert.match(paused.message, /旧版用量授权/u);
  assert.equal(paused.retryVerification.mode, 'generate');
  assert.equal(paused.proposalId, proposalId);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 0 });
  const retried = await f.request(`${delivery.route}/automatic-delivery/retry-verification`, {
    planRevision: checkpoint.planRevision, updatedAt: paused.updatedAt, modelUsageConfirmed: true,
  });
  assert.equal(retried.status, 202, JSON.stringify(retried.body));
  await waitFor(delivery.status, state => state.executionId, '当前授权后继续开发');
  const { body: { proposals } } = await f.request(`${delivery.route}/verification-plans`);
  assert.equal(proposals[0].id, proposalId);
  assert.equal(proposals[1].approved, true);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 2, start: 1 });
});

for (const legacyCheckpoint of [false, true]) test('completed delivery stays historical after plan revision and requires explicit new approval: legacy=' + legacyCheckpoint, async t => {
  const f = await fixture(t, { allowDevelopmentReplacement: true, downloadArchive: acceptedArchiveFixture });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.executionId, 'original execution');
  const previous = f.executions.get(delivery.id);
  Object.assign(previous, { active: false, status: 'accepted', accepted: true, candidateCommit: 'a'.repeat(40), actions: { canDownload: true } });
  await waitFor(delivery.status, state => state.status === 'completed', 'old completion');
  const first = (await f.request(delivery.route)).body.run;
  const oldCheckpoint = f.persistedRun(delivery.id).automaticDelivery.archiveCheckpoint;
  const tasks = first.tasks.map(task => ({ ...task, acceptance: [...task.acceptance, 'Initial result must be exactly empty.'] }));
  const action = `${delivery.route}/action`;
  assert.equal((await f.request(action, { action: 'revise_plan', revision: first.planRevision, tasks })).status, 200);
  const readRun = async () => (await f.request(delivery.route)).body.run;
  const plan = await waitFor(readRun, run => run.status === 'awaiting_review', 'revised plan');
  assert.equal((await f.request(action, { action: 'approve_plan', revision: plan.planRevision, specRevision: plan.specRevision })).status, 200);
  await waitFor(readRun, run => run.status === 'succeeded', 'approved revision');
  const ready = await waitFor(delivery.status, state => state.recovery?.action === 'verification', 'explicit recovery');
  assert.equal(ready.downloadAvailable, false);
  assert.equal(ready.recovery.requiresModelApproval, true);
  assert.equal(f.persistedRun(delivery.id).automaticDelivery.status, 'completed');
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });
  const route = `${delivery.route}/automatic-delivery/retry-from-failure`;
  assert.equal((await f.request(route, { revision: ready.recovery.revision, modelUsageConfirmed: false })).status, 400);
  assert.equal((await f.request(route, { revision: ready.recovery.revision, modelUsageConfirmed: true })).status, 202);
  const next = await waitFor(delivery.status, state => state.executionId && state.executionId !== previous.id, 'new execution');
  assert.equal(f.calls.start, 2);
  assert.equal(previous.status, 'accepted');
  assert.notEqual(next.executionId, previous.id);
  assert.notEqual(next.downloadAvailable, true);
  assert.equal(f.persistedRun(delivery.id).automaticDelivery.archiveCheckpoint, null);
  const current = f.executions.get(delivery.id).at(-1);
  Object.assign(current, { status: 'accepted', active: false, accepted: true, candidateCommit: 'b'.repeat(40), actions: { canDownload: true } });
  if (legacyCheckpoint) {
    await f.restart({ afterClose: async directory => {
      const file = path.join(directory, `${previous.binding.projectId}.json`);
      const project = JSON.parse(await readFile(file, 'utf8'));
      Object.assign(project.runs.find(run => run.id === delivery.id).automaticDelivery, {
        status: 'failed', stage: 'delivery', archiveCheckpoint: { ...oldCheckpoint, status: 'failed', failureId: randomUUID() }
      });
      await writeFile(file, JSON.stringify(project));
    } });
    const recovery = await waitFor(delivery.status, state => state.recovery?.action === 'delivery', 'legacy archive recovery');
    assert.equal(recovery.downloadAvailable, false);
    assert.equal(recovery.recovery.requiresModelApproval, false);
    assert.equal((await f.request(route, { revision: recovery.recovery.revision, modelUsageConfirmed: false })).status, 202);
  }
  const completed = await waitFor(delivery.status, state => state.status === 'completed', 'revised archive');
  assert.equal(completed.downloadAvailable, true);
  assert.equal(completed.candidateCommit, 'b'.repeat(40));
});

for (const location of ['execution', 'task']) test(`普通运行的${location}基础设施失败不进入收费重开发恢复`, async t => {
  let inspections = 0;
  const f = await fixture(t, { allowSameDevelopmentRetry: true, engineeringFixture: smallDependencyEngineering(),
    getRetryEvidence: () => { inspections++; throw new Error('Infrastructure must not be inspected for coding repair'); } });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.executionId, 'first development');
  const row = f.executions.get(delivery.id), original = f.persistedRun(delivery.id);
  const classification = { category: 'test_infrastructure_error', route: 'retry_verification', diagnosticCodes: ['test_environment_unavailable'] };
  Object.assign(row, { status: 'failed', active: false, totalModelCalls: 0, modelCalls: [],
    executionEngine: 'persistent_worker', executionMode: 'task_dag', workflow: { stage: 'self_check', errorCode: 'verification_infrastructure_failed' },
    ...(location === 'execution' ? { failureClassification: classification } : {}),
    tasks: [{ id: original.tasks[0].id, status: 'failed', ...(location === 'task' ? { failureClassification: classification } : {}) },
      { id: 'delivery-notes', status: 'pending' }] });
  row.budget.attemptModelCalls = 2; row.budget.originalAuthorizationContinuation = true;
  const failed = await waitFor(delivery.status, state => state.status === 'failed', 'park infrastructure failure');
  assert.equal(failed.retryDevelopment, undefined);
  assert.equal(inspections, 0);
  assert.equal((await f.request(`${delivery.route}/automatic-delivery/retry-development`, {
    modelUsageConfirmed: true, executionId: row.id, planRevision: original.planRevision, updatedAt: failed.updatedAt,
  })).status, 409);
  await f.restart();
  assert.equal((await delivery.status()).executionId, row.id);
  assert.equal((await delivery.status()).retryDevelopment, undefined);
  assert.deepEqual(f.calls, { spec: 1, engineering: 1, verification: 1, start: 1 });
});

test('expired engineering repair needs explicit consent and keeps its deadline, call ceiling and history across restart', async t => {
  const { priorPlan, newPlan, badDefinition, fixedDefinition, diagnostic } = engineeringReturnCase();
  const f = await fixture(t, {
    engineeringMaxCalls: 2,
    engineeringRepairDiagnostic: run => run.engineeringPlan?.proposal.title === priorPlan.title
      && (run.automaticDelivery.status === 'failed' || run.automaticDelivery.engineeringRepairFrom) ? diagnostic : '',
    engineeringFixture: attempt => attempt === 1 ? priorPlan : newPlan,
    verificationDefinition: (_attempt, input) => input.engineeringContract.views[0].selectors[0].testId === 'resource-results' ? fixedDefinition : badDefinition,
  });
  const delivery = await f.start();
  await waitFor(delivery.status, state => state.status === 'failed', '工程失败检查点');
  await f.restart({ async afterClose(directory) {
    const before = f.persistedRun(delivery.id);
    const filename = path.join(directory, `${before.projectId}.json`);
    const project = JSON.parse(await readFile(filename, 'utf8'));
    project.runs.find(run => run.id === delivery.id).engineeringStartedAt = '2000-01-01T00:00:00.000Z';
    await writeFile(filename, JSON.stringify(project));
  } });
  const expired = await delivery.status(), old = f.persistedRun(delivery.id), calls = { ...f.calls };
  assert.equal(expired.retryVerification.mode, 'plan');
  assert.equal(expired.retryVerification.renewsEngineeringWindow, true);
  assert.equal(old.engineeringRepairWindows, undefined);
  const route = `${delivery.route}/automatic-delivery/retry-from-failure`;
  const payload = { revision: expired.recovery.revision, modelUsageConfirmed: true };
  assert.equal((await f.request(route, { ...payload, modelUsageConfirmed: false })).status, 400);
  assert.equal((await f.request(route, { ...payload, revision: '0'.repeat(64) })).status, 409);
  assert.deepEqual(f.calls, calls);
  assert.equal((await f.request(route, payload)).status, 202);
  assert.equal((await f.request(route, payload)).status, 409);
  await waitFor(delivery.status, state => state.executionId, '有界工程修复接续');
  const next = f.persistedRun(delivery.id), window = next.engineeringRepairWindows.at(-1);
  assert.equal(next.engineeringStartedAt, old.engineeringStartedAt);
  assert.deepEqual(next.engineeringBudget, old.engineeringBudget);
  assert.deepEqual(next.engineeringHistory.slice(0, old.engineeringHistory.length), old.engineeringHistory);
  assert.equal(next.engineeringCalls, 2);
  assert.equal(next.engineeringRepairWindows.length, 1);
  assert.equal(window.remainingCalls, 1);
  assert.equal(Date.parse(window.deadline) - Date.parse(window.startedAt), next.engineeringBudget.totalTimeoutMs);
  const settledCalls = { ...f.calls };
  await f.restart();
  assert.deepEqual(f.persistedRun(delivery.id).engineeringRepairWindows, next.engineeringRepairWindows);
  assert.deepEqual(f.calls, settledCalls);
});

test('a single-task whole-project checklist defect gets one formal revision, preserving old approval and refusing duplicate recovery', async t => {
  const options = frozenChecklistDependencyFixture();
  let releaseRebuild, rebuilding = false, proposalCalls = 0;
  const gate = new Promise(resolve => { releaseRebuild = resolve; });
  options.wrapVerificationService = service => ({ ...service, async propose(...args) {
    if (++proposalCalls === 2) { rebuilding = true; await gate; }
    return service.propose(...args);
  } });
  const engineering = options.engineeringFixture;
  engineering.tasks[0].requirementIds = ['R-001', 'R-002'];
  engineering.tasks[0].writePaths.push(...engineering.tasks[1].writePaths);
  engineering.tasks.splice(1);
  const f = await fixture(t, options), delivery = await f.start();
  const started = await waitFor(delivery.status, state => state.executionId || state.status === 'failed', '原整项目清单冻结');
  assert.ok(started.executionId, JSON.stringify(started));
  const before = f.persistedRun(delivery.id);
  const row = f.executions.get(delivery.id);
  settleReviewFailure(row, { executionMode:'whole_project', tasks:[], workflow:{stage:'testing'}, budget:{}, reviewHistory:[],
    failureHelp:{action:'review_checklist',code:'browser_item_text_mismatch',checkId:'state-persisted',detail:'已核对的条目全文缺陷'} });
  try {
    const rebuildingState = await waitFor(delivery.status, () => rebuilding, '清单模型重建停点');
    assert.equal(rebuildingState.stage, 'verification');
    assert.equal(rebuildingState.usageByStage.development.confirmedCalls, 1, 'retained development usage cannot become zero during checklist rebuild');
  } finally { releaseRebuild(); }
  const repaired = await waitFor(delivery.status, state => state.status === 'failed' || state.executionId && state.executionId !== started.executionId, '正式修订');
  assert.notEqual(repaired.status, 'failed', JSON.stringify(repaired));
  const next = f.persistedRun(delivery.id);
  assert.notEqual(next.planRevision, before.planRevision);
  assert.equal(next.specRevision, before.specRevision);
  assert.equal(next.automaticDelivery.automaticDevelopmentRepairs.length,1);
  assert.equal(next.automaticDelivery.authorizationId,before.automaticDelivery.authorizationId);
  const {body:{proposals}} = await f.request(`${delivery.route}/verification-plans`);
  assert.equal(proposals[0].status,'superseded');assert.equal(proposals[0].frozenForCoding,true);
  assert.equal(proposals[1].status,'approved');
  const oldCalls={...f.calls};await f.restart();assert.deepEqual(f.calls,oldCalls);
  const again = await f.request(`${delivery.route}/automatic-delivery/retry-from-failure`,{revision:'0'.repeat(64),modelUsageConfirmed:true});
  assert.equal(again.status,409);assert.deepEqual(f.calls,oldCalls);
});

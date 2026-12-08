import http from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFile, stat } from 'node:fs/promises';
import { ProjectStore } from './lib/store.mjs';
import { SPECIFICATION_REPAIR_MAX_ATTEMPTS, Orchestrator } from './lib/orchestrator.mjs';
import { HttpError, parseDocument } from './lib/documents.mjs';
import { createZip } from './lib/zip.mjs';
import { inspectDeliveryManifest } from './lib/delivery-report.mjs';
import { SimulatedTaskService } from './lib/simulated-tasks.mjs';
import { createLocalExecutionSubject, restoreLocalExecutionSubject } from './lib/team-access.mjs';
import { createVerificationRecovery } from './lib/verification-recovery.mjs';
import { createVerificationRepairRoutingModel } from './lib/verification-model-repair-routing.mjs';
import { inspectVerificationProposal } from './lib/verification-contract.mjs';
import { executionWorkflowTask } from './lib/workflow-module.mjs';
import { missingHttpCountDependencies } from './lib/verification-http-count-dependencies.mjs';
import { missingHttpStateDependencies } from './lib/verification-http-state-dependencies.mjs';
import { missingHttpSettingsDependencies } from './lib/verification-http-settings-dependencies.mjs';
import { compileHttpDomProofs } from './lib/verification-http-dom-proof.mjs';
import { loginContinuationDraft, loginRevisionNote, loginRevisionTask, previousLoginPlan } from './lib/verification-login-continuation.mjs';
import { reconcileEndedPreviews } from './lib/preview-output-recovery.mjs';
import { AGENT_ROLES, createAgentSettings } from './lib/agent-settings.mjs';
import { createMcpStore } from './lib/mcp-store.mjs';
import { callMcpTool, probeMcpServer } from './lib/mcp-client.mjs';
import { createAgentPlanner } from './lib/agent-planner.mjs';
import { createSpecificationMeetingModels, meetingModelReadiness } from './lib/specification-meeting-model.mjs';
import { requiresPackagedBrowserEvidence } from './lib/specification-meeting.mjs';
import { AUTOMATIC_BUDGET, createAutomaticDelivery } from './lib/automatic-delivery.mjs';
import { createAgenticDeliveryService } from './lib/agentic-delivery.mjs';
import { startLivePreview } from './lib/live-preview.mjs';
import { createAgenticLlm } from './lib/agentic-llm.mjs';
import { createCandidateDeliveryWorkbench } from './lib/candidate-delivery-workbench.mjs';
import { createLightweightModel } from './lib/lightweight-model.mjs';
import { repeatedCounterSteps } from './public/verification-draft.js';
import { contentRevision } from './lib/planning-review.mjs';
import { createFactoryWorkbench } from './lib/factory-workbench.mjs';
import { FACTORY_VERSION, factoryBinaryPath } from './lib/factory-release.mjs';

import { DEFAULT_STACK, PLATFORM_DEFAULTS } from './lib/platform-defaults.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MAX_REQUEST = 6 * 1024 * 1024;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
const requestBodies = new WeakMap();
const requestChecks = new WeakMap();
const responseRedactors = new WeakMap();

async function readJson(request) {
  requestChecks.get(request)?.();
  if (requestBodies.has(request)) return requestBodies.get(request);
  if (!/^application\/json(?:;|$)/iu.test(request.headers['content-type'] ?? '')) throw new HttpError(400, '请使用 application/json 提交数据。');
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_REQUEST) throw new HttpError(400, '上传请求不能超过 6 MB。');
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    requestChecks.get(request)?.(); requestBodies.set(request, parsed); return parsed;
  } catch (error) { if (Number.isInteger(error.status)) throw error; throw new HttpError(400, '请求不是有效的 JSON 对象。'); }
}

function respond(response, status, body, contentType = 'application/json; charset=utf-8', headers = {}) {
  if (contentType.startsWith('application/json') && body && typeof body === 'object' && !Buffer.isBuffer(body)) body = responseRedactors.get(response)?.(body) ?? body;
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  response.writeHead(status, { 'Content-Type': contentType, 'Content-Length': bytes.length, 'Cache-Control': 'no-store', ...headers });
  response.end(bytes);
}

// Costly execution and its private records are local-workbench capabilities.
// Bind Host to the listening port as well as loopback to reject DNS rebinding.
function requireLocalExecutionRequest(request, server) {
  let target;
  try { target = new URL(`http://${request.headers.host}`); } catch { throw new HttpError(403, '请从本机工作台查看或操作代码执行。'); }
  const address = server.address();
  if (!address || typeof address !== 'object' || !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
    || target.username || target.password || target.pathname !== '/' || target.search || target.hash
    || Number(target.port || 80) !== address.port || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)) {
    throw new HttpError(403, '请从本机工作台查看或操作代码执行。');
  }
  if (request.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, '请从本机工作台发起代码执行操作。');
}

function exactFields(body, fields) {
  if (Object.keys(body).length !== fields.length || fields.some(field => typeof body[field] !== 'string' || !body[field])) throw new HttpError(400, '执行请求字段无效，请刷新范围与状态后重试。');
  return body;
}

function dataFields(body, fields) {
  if (Object.keys(body).length !== fields.length || fields.some(field => !Object.hasOwn(body, field))) throw new HttpError(400, '变更请求字段无效，请刷新当前输入版本后重试。');
  return body;
}

/** Load local dotenv values without dependencies, never overriding process variables. */
export async function loadEnv(filename = path.join(ROOT, '.env')) {
  let contents;
  try { contents = await readFile(filename, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const line of contents.split(/\r?\n/u)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/u);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/u, '').trim();
    process.env[match[1]] = value;
  }
}

export async function createApp(options = {}) {
  const store = options.store ?? await new ProjectStore(options.dataDir ?? process.env.DATA_DIR ?? path.join(ROOT, 'data')).init();
  const automaticArchives = new Map();
  const sealAutomaticArchives = options.automaticArchiveSealing ?? (options.plannedExecutionService === undefined);
  const host = options.host ?? process.env.HOST ?? '127.0.0.1';
  const teamEnabled = options.teamEnabled ?? process.env.TASKFLOW_TEAM_MODE === '1';
  let agentSettings;
  try { agentSettings = await createAgentSettings({ directory: path.join(store.directory, 'agent-settings'),
    disableCodex: teamEnabled || !['127.0.0.1', 'localhost', '::1'].includes(host),
    ...(options.agentEnvironment === undefined ? {} : { environment: options.agentEnvironment }) }); }
  catch (cause) { try { await options.executionService?.shutdown(); } catch { cause.executionCleanupFailed = true; } throw cause; }
  const mcpStore = await createMcpStore({ directory: path.join(store.directory, 'mcp-servers') });
  function projectSourceVersion(projectId) {
    const { revision, generation } = store.getSourceVersion(projectId);
    return { sourceVersion: { revision, generation } };
  }
  const planner = options.planner ?? createAgentPlanner(await import('./lib/planner.mjs'), agentSettings);
  const orchestrator = new Orchestrator(store, planner, { stepDelayMs: options.stepDelayMs ?? process.env.WORKFLOW_STEP_DELAY_MS ?? 350,
    ...Object.fromEntries(['engineeringMaxCalls', 'engineeringTimeoutMs', 'engineeringTotalTimeoutMs'].filter(key => options[key] !== undefined).map(key => [key, options[key]])),
    ...(options.specificationMaxCalls === undefined ? {} : { specificationMaxCalls: options.specificationMaxCalls }),
    ...(options.specificationTimeoutMs === undefined ? {} : { specificationTimeoutMs: options.specificationTimeoutMs }) });
  orchestrator.specificationMeetingExecutor = options.specificationMeetingExecutor;
  orchestrator.specificationMeetingTimeoutMs = options.specificationMeetingTimeoutMs;
  const resolveMeetingModel = role => agentSettings.resolve(role);
  orchestrator.specificationMeetingModels = (callbacks = {}) => createSpecificationMeetingModels({
    ...callbacks, resolve: resolveMeetingModel, fetchImpl: options.specificationMeetingModelFetch,
  });
  const executionService = options.executionService === null ? null : options.executionService ?? await (await import('./lib/web-execution-service.mjs')).createWebExecutionService({
    rootDir: path.resolve(options.executionRootDir ?? path.join(store.directory, 'executions')),
    getPlanning: async (projectId, runId) => store.getPersistedRunContext(projectId, runId),
    getConfig: () => agentSettings.resolve('coding'), getReviewConfig: () => agentSettings.resolve('review'),
  });
  try { await orchestrator.init(); }
  catch (cause) { try { await executionService?.shutdown(); } catch { cause.executionCleanupFailed = true; } throw cause; }
  const simulationService = new SimulatedTaskService(store, { executor: options.simulatedExecutor,
    assertControlAvailable: projectId => {
      if (orchestrator.closed || orchestrator.projectActions.has(projectId) || orchestrator.projectAdmissions.has(projectId) || orchestrator.projectCheckpoints.has(projectId)) throw new HttpError(409, '项目规划或需求变更正在保存，请稍后操作模拟运行。');
    },
    withCheckpoint: (projectId, work) => orchestrator.withProjectCheckpoint(projectId, work) });
  try { await simulationService.init(); }
  catch (cause) { await Promise.allSettled([orchestrator.shutdown(), executionService?.shutdown()]); throw cause; }
  orchestrator.assertSimulationIdle = projectId => simulationService.assertIdle(projectId);
  const verificationRoot = path.resolve(options.verificationPlanningRootDir ?? path.join(store.directory, 'verification-planning'));
  const plannedRoot = path.resolve(options.plannedExecutionRootDir ?? path.join(store.directory, 'planned-executions'));
  const verificationRecovery = createVerificationRecovery({ root: verificationRoot, getPlanning: (projectId, runId) => store.getPersistedRunContext(projectId, runId) });
  const verificationWire = (options.agentEnvironment ?? process.env).TASKFLOW_VERIFICATION_HTTP_WIRE;
  function resolveAgent(role) {
    const config = agentSettings.resolve(role);
    return role === 'verification' && verificationWire && !config.codexExecutable ? { ...config, wireFormat: verificationWire } : config;
  }
  const agenticDefault = options.agenticDeliveryDefault === true
    || (options.agenticDeliveryDefault !== false && process.env.TASKFLOW_AGENTIC_DELIVERY === '1');
  let sourceChangeService, verificationPlanningService, plannedExecutionService, teamAccess, localReleasesService, plannedDatasetService, evolutionService, automaticDelivery, candidateDelivery, agenticDelivery;
  async function readPriorVerificationDefinition(binding, sourceProposalId) {
    try {
      const run = store.getPersistedRunSnapshot(binding.projectId, binding.runId);
      if (run.specRevision !== binding.specRevision || run.planRevision !== binding.planRevision || !run.revisionHistory?.plan?.length) return null;
      const graph = tasks => contentRevision(tasks.map(({ id, dependsOn, requirementIds, writePaths }) => ({ id, dependsOn, requirementIds, writePaths })));
      const prior = run.revisionHistory.plan.findLast(entry => entry.specRevision === run.specRevision
        && entry.approvals?.plan?.revision === entry.revision && graph(entry.tasks) === graph(run.tasks));
      if (!prior) return null;
      const identity = { projectId: binding.projectId, runId: binding.runId, specRevision: binding.specRevision, planRevision: prior.revision };
      const { proposals } = await verificationPlanningService.list({ projectId: binding.projectId, runId: binding.runId });
      const source = proposals.findLast(row => (!sourceProposalId || row.id === sourceProposalId)
        && row.status === 'approved' && row.frozenForCoding && row.approval?.revision === row.revision && row.proposal?.browser
        && row.binding?.planRevision === prior.revision && row.binding.specRevision === run.specRevision
        && row.binding.sourceRevision === run.sourceRevision && row.binding.sourceGeneration === (run.sourceGeneration ?? 0));
      if (!source) return null;
      const checked = inspectVerificationProposal({ proposal: source.proposal, binding: identity, requirements: run.spec.requirements.map(({ id }) => id),
        tasks: prior.tasks.map(executionWorkflowTask) });
      return checked.manifestHash === source.manifestHash ? { definition: source.proposal, browser: checked.browser } : null;
    } catch { return null; }
  }
  const readPriorVerificationBrowser = async binding => (await readPriorVerificationDefinition(binding))?.browser ?? null;
  try {
    verificationPlanningService = options.verificationPlanningService === null ? null : options.verificationPlanningService ?? await (await import('./lib/verification-planning-service.mjs')).createVerificationPlanningService({
      rootDir: verificationRoot,
      getPlanning: async (projectId, runId) => store.getPersistedRunContext(projectId, runId),
      getPlanningSync: (projectId, runId) => store.getPersistedRunContext(projectId, runId),
      getConfig: () => resolveAgent('verification'),
      dependencies: {
        createModel: options => createVerificationRepairRoutingModel(options, readPriorVerificationBrowser),
        readPriorBrowser: readPriorVerificationBrowser,
      },
    });
    if (options.plannedExecutionService === undefined) await reconcileEndedPreviews(path.join(plannedRoot, 'previews'));
    plannedExecutionService = options.plannedExecutionService === null ? null : options.plannedExecutionService ?? await (await import('./lib/planned-execution-service.mjs')).createPlannedExecutionService({
      rootDir: plannedRoot, verificationService: verificationPlanningService,
      getPlanningSync: (projectId, runId) => store.getPersistedRunContext(projectId, runId),
      getConfig: () => agentSettings.resolve('coding'), getReviewConfig: () => agentSettings.resolve('review'),
      timeoutMs: options.plannedExecutionTimeoutMs,
      dependencies: {
        // Interactive browsing transfers more approved assets than one scripted acceptance.
        startPreviewRuntime: async input => (await import('./lib/web-runtime.mjs')).startWebRuntime({ ...input, maxOutputBytes: 4 * 1024 * 1024 }),
        hasExternalActivity: projectId => !!localReleasesService?.hasActivity(projectId) || !!evolutionService?.hasActivity(projectId) || !!plannedDatasetService?.hasActivity(projectId),
        requiresExecutionSubject: () => !!teamAccess },
      withCheckpoint: (projectId, work) => orchestrator.withProjectCheckpoint(projectId, () => {
        if (typeof executionService?.withProjectCheckpoint !== 'function') throw new HttpError(409, '无法核对已有代码执行状态，暂不能开始研发。');
        return executionService.withProjectCheckpoint(projectId, work);
      }),
    });
    const localLifecycleEnabled = options.localLifecycleEnabled ?? (typeof plannedExecutionService?.authorizeAcceptedSource === 'function' && typeof verificationPlanningService?.assertApprovedDefinition === 'function');
    if (localLifecycleEnabled) {
      const lifecycleCheckpoint = (projectId, work) => orchestrator.withProjectCheckpoint(projectId, () => {
        if (![executionService, verificationPlanningService, plannedExecutionService].every(service => typeof service?.withProjectCheckpoint === 'function')) throw new HttpError(409, '当前服务无法核对本机业务版本的安全检查点。');
        return executionService.withProjectCheckpoint(projectId, () => verificationPlanningService.withProjectCheckpoint(projectId, () => plannedExecutionService.withProjectCheckpoint(projectId, work)));
      });
      localReleasesService = options.localReleasesService ?? await (await import('./lib/planned-local-releases.mjs')).createPlannedLocalReleases({
        rootDir: path.join(plannedRoot, 'local-releases'), authorizeExecution: (input, context) => plannedExecutionService.authorizeAcceptedSource(input, context),
        withCheckpoint: lifecycleCheckpoint, assertIdle: () => true,
      });
      plannedDatasetService = options.plannedDatasetService ?? await (await import('./lib/planned-dataset.mjs')).createPlannedDatasetService({
        rootDir: path.join(plannedRoot, 'datasets'), sourceRootDir: plannedRoot, authorizeStoppedDataset: runtimeRef => localReleasesService.authorizeStoppedDataset(runtimeRef),
      });
      evolutionService = options.evolutionService ?? await (await import('./lib/planned-evolution.mjs')).createPlannedEvolutionService({
        rootDir: path.join(plannedRoot, 'evolutions'), sourceRootDir: plannedRoot, getPlanningSync: (projectId, runId) => store.getPersistedRun(projectId, runId),
        verificationService: verificationPlanningService, plannedService: plannedExecutionService, releaseService: localReleasesService, datasetService: plannedDatasetService, withCheckpoint: lifecycleCheckpoint,
      });
    }
    sourceChangeService = options.sourceChangeService === null ? null : options.sourceChangeService ?? await (await import('./lib/source-change-service.mjs')).createSourceChangeService({
      rootDir: path.resolve(options.sourceChangeRootDir ?? path.join(store.directory, 'source-changes')), store,
      withCheckpoint: (projectId, work) => orchestrator.withProjectCheckpoint(projectId, () => {
        if (typeof executionService?.withProjectCheckpoint !== 'function' || typeof verificationPlanningService?.withProjectCheckpoint !== 'function' || typeof plannedExecutionService?.withProjectCheckpoint !== 'function') throw new HttpError(409, '执行或测试提案服务无法确认项目安全检查点，变更仍可保存为待应用。');
        return executionService.withProjectCheckpoint(projectId, () => verificationPlanningService.withProjectCheckpoint(projectId, () => plannedExecutionService.withProjectCheckpoint(projectId, work)));
      }),
    });
    if (teamEnabled) teamAccess = await (await import('./lib/team-access.mjs')).createTeamAccess({ rootDir: path.resolve(options.teamRootDir ?? path.join(store.directory, 'team-access')) });
    automaticDelivery = createAutomaticDelivery({
      store, orchestrator, verification: verificationPlanningService, planned: plannedExecutionService, recovery: verificationRecovery,
      ...(sealAutomaticArchives ? {
        async sealArchive(binding) {
          const { projectId, runId, executionId } = binding;
          const archive = await downloadPlannedSource({ projectId, runId, executionId }, binding);
          const run = store.getPersistedRunSnapshot(projectId, runId);
          if (!requiresPackagedBrowserEvidence(run)) return archive.archiveHash;
          const { verifyPlannedArchiveDelivery } = await import('./lib/planned-archive-delivery-check.mjs');
          const evidence = await verifyPlannedArchiveDelivery({ buffer: archive.buffer, expected: { ...binding, archiveHash: archive.archiveHash },
            outputDir: path.join(store.directory, 'candidate-delivery', 'archive-checks'), executable: process.env.EXECUTION_SANDBOX_EXE });
          if (evidence.status !== 'checks_passed' || evidence.archiveHash !== archive.archiveHash || evidence.terminationConfirmed !== true) {
            throw new HttpError(409, '同一源码包的干净目录启动或网页功能检查未通过。');
          }
          return { archiveHash: archive.archiveHash, checkedArchive: true };
        },
      } : {}),
      archiveRecovery: readArchiveRecovery,
      reviseFailedChecklist: ({ projectId, runId, planRevision, tasks, feedback }, assertAccess) =>
        atPlanRevisionCheckpoint(projectId, () => orchestrator.action(projectId, runId, {
          action: 'revise_plan', revision: planRevision, tasks, feedback,
        }, { automatic: true, assertAccess })),
      async retryArchive({ projectId, runId, executionId, candidateCommit, failureId }) {
        const identity = { projectId, runId, executionId };
        const current = readArchiveRecovery(identity);
        if (current?.failureId !== failureId || current?.candidateCommit !== candidateCommit) {
          throw new HttpError(409, '源码封包检查点已变化，请刷新后继续。');
        }
        await downloadPlannedSource(identity);
      },
      async repairHttpDependencies(binding, sourceProposalId) {
        const checked = await readPriorVerificationDefinition(binding, sourceProposalId);
        if (!checked) return null;
        const run = store.getPersistedRunSnapshot(binding.projectId, binding.runId);
        const proposal = structuredClone(checked.definition);
        const contract = run.engineeringPlan?.proposal;
        const dependencies = () => [...missingHttpCountDependencies(proposal.steps, contract), ...missingHttpStateDependencies(proposal.steps, contract),
          ...missingHttpSettingsDependencies(proposal.steps, contract)];
        const missing = dependencies();
        for (const issue of missing) {
          const consumer = proposal.steps.find(step => step.id === issue.dependencyStepId);
          consumer.dependsOn = [...new Set([...consumer.dependsOn, ...issue.missingDependencyIds])];
        }
        if (dependencies().length) return null;
        const domProof = compileHttpDomProofs(proposal, contract);
        if (!missing.length && !domProof.corrections.length) return null;
        const details = [...missing.map(item => `${item.dependencyStepId} 补齐 ${item.missingDependencyIds.join('、')} 前置。`),
          ...domProof.corrections.map(item => `${item.assertionId} 使用 ${item.browserStepId} 的真实页面结果。`)];
        return { proposal: domProof.definition, feedback: `已核对原清单 ${sourceProposalId}。${details.join('')}` };
      },
      getSettingsRevision: () => agentSettings.view().revision,
      getSettingsFingerprint: authorizationId => createHmac('sha256', authorizationId)
        .update(JSON.stringify(AGENT_ROLES.map(({ id }) => resolveAgent(id)))).digest('hex'),
      restoreSubject: value => teamAccess ? teamAccess.restoreExecutionSubject(value) : restoreLocalExecutionSubject(value),
      checkProject: (projectId, { replacingVerification = false } = {}) => orchestrator.withProjectCheckpoint(projectId, () => {
        // The verification service owns the atomic replacement admission and checks its own lock.
        const services = [executionService, !replacingVerification && verificationPlanningService, plannedExecutionService].filter(Boolean);
        const check = index => index === services.length ? undefined : services[index].withProjectCheckpoint(projectId, () => check(index + 1));
        return check(0);
      }),
      preflight: () => {
        if (!planner.getModelConfig().configured) throw new HttpError(409, '请在 Agent 角色中配置需求分析模型。');
        try {
          for (const role of ['engineering', 'verification', 'coding', 'review']) agentSettings.resolve(role);
        } catch { throw new HttpError(409, '请在 Agent 角色中配置工程规划、测试设计、编码和代码审查后再启动。'); }
        const preparationIssue = typeof plannedExecutionService.preparationIssue === 'function' ? plannedExecutionService.preparationIssue()
          : plannedExecutionService.canPrepare?.() === false ? '代码隔离执行或交付凭据尚不可用。请检查本机执行配置后再启动。' : null;
        if (preparationIssue) throw new HttpError(409, preparationIssue);
      },
    });
    candidateDelivery = createCandidateDeliveryWorkbench({
      store,
      rootDir: path.join(store.directory, 'candidate-delivery'),
      profilesDir: options.candidateDeliveryProfilesDir ?? process.env.TASKFLOW_DELIVERY_PROFILES_DIR,
      verificationRoot: options.candidateDeliveryVerificationRoot ?? process.env.TASKFLOW_DELIVERY_VERIFY_DIR,
      enabled: options.candidateDeliveryEnabled === true,
      protocol: options.candidateDeliveryProtocol,
      executable: options.candidateDeliveryExecutable ?? process.env.EXECUTION_SANDBOX_EXE,
      modelForRole: role => createLightweightModel({
        config: resolveAgent({ design: 'engineering', development: 'coding', acceptance: 'verification', review: 'review' }[role]),
        fetchImpl: options.candidateDeliveryModelFetch,
      }),
      runDelivery: options.candidateDeliveryRun,
      checkProject: (projectId, work) => orchestrator.withProjectCheckpoint(projectId, () => {
        if (automaticDelivery.ownsProject(projectId)) throw new HttpError(409, '该项目仍有原自动交付运行。');
        const services = [executionService, verificationPlanningService, plannedExecutionService].filter(Boolean);
        const check = index => index === services.length ? work() : services[index].withProjectCheckpoint(projectId, () => check(index + 1));
        return check(0);
      }),
    });
    agenticDelivery = createAgenticDeliveryService({
      store,
      dataDir: store.directory,
      agentSettings,
      llmForRole: options.agenticLlmForRole ?? null,
      executable: options.agenticExecutable ?? process.env.EXECUTION_SANDBOX_EXE,
      ...(options.agenticUseSandbox !== undefined ? { useSandbox: options.agenticUseSandbox } : {}),
      ...(options.agenticStartRuntime ? { startRuntime: options.agenticStartRuntime } : {}),
      ...(options.agenticLaunchBrowser ? { launchBrowser: options.agenticLaunchBrowser } : {}),
      ...(options.agenticRunTests ? { runTests: options.agenticRunTests } : {}),
      ...(options.agenticRunBrowser !== undefined ? { runBrowser: options.agenticRunBrowser } : {}),
      ...(options.agenticVerifyArchive !== undefined ? { verifyArchive: options.agenticVerifyArchive } : {}),
      ...(options.agenticColdStartCheck !== undefined ? { coldStartCheck: options.agenticColdStartCheck } : {}),
      ...(options.agenticBudget ? { budget: options.agenticBudget } : {}),
    });
    orchestrator.assertAutomaticDispatch = automaticDelivery.assertDispatch;
    await candidateDelivery.init();
    await agenticDelivery.init();
    await automaticDelivery.init();
  } catch (cause) { await Promise.allSettled([automaticDelivery?.shutdown(), candidateDelivery?.shutdown(), agenticDelivery?.shutdown()]); await Promise.allSettled([evolutionService?.shutdown(), localReleasesService?.shutdown(), plannedDatasetService?.close(), simulationService.shutdown(), orchestrator.shutdown(), executionService?.shutdown(), verificationPlanningService?.shutdown(), plannedExecutionService?.shutdown(), teamAccess?.close()]); throw cause; }
  const fixedAdmission = (projectId, work) => {
    if (typeof verificationPlanningService?.withProjectCheckpoint !== 'function' || typeof plannedExecutionService?.withProjectCheckpoint !== 'function') throw new HttpError(409, '尚不能核对测试提案和研发执行状态。');
    return verificationPlanningService.withProjectCheckpoint(projectId, () => plannedExecutionService.withProjectCheckpoint(projectId, work));
  };
  function atPlanRevisionCheckpoint(projectId, work) {
    const services = [executionService, verificationPlanningService, plannedExecutionService].filter(Boolean);
    if (services.some(service => typeof service.withProjectCheckpoint !== 'function')) {
      throw new HttpError(409, '无法核对项目是否有开发、验收准备或预览在途，修改草稿仍可保留。');
    }
    return services.reduceRight((next, service) => () => service.withProjectCheckpoint(projectId, next), work)();
  }
  const factoryWorkbench = options.factoryWorkbench ?? createFactoryWorkbench({
    dataDir: store.directory, binary: process.env.TASKFLOW_FACTORY_BINARY || factoryBinaryPath(ROOT),
  });
  function automaticArchiveBinding(run, { projectId, runId, executionId }, expected) {
    const { specRevision, planRevision } = run;
    const delivery = run.automaticDelivery;
    if (!delivery || delivery.executionId !== executionId || !delivery.candidateCommit
      || orchestrator.sourceSuperseded(store.get(projectId), run)) return null;
    const checkpoint = delivery.archiveCheckpoint;
    if (expected) {
      if (delivery.status !== 'running' || checkpoint?.status !== 'sealing'
        || contentRevision(checkpoint.binding) !== contentRevision(expected)) return null;
    } else if (delivery.status !== 'completed' || checkpoint && checkpoint.status !== 'sealed') return null;
    const binding = { projectId, runId, specRevision, planRevision, candidateCommit: delivery.candidateCommit };
    if (checkpoint && (Object.entries({ ...binding, executionId, sourceRevision: run.sourceRevision, sourceGeneration: run.sourceGeneration ?? 0,
      proposalId: delivery.proposalId }).some(([name, value]) => checkpoint.binding[name] !== value))) return null;
    return { manifest: { ...binding, ...(checkpoint ? { manifestHash: checkpoint.binding.manifestHash } : {}) }, checkpoint };
  }
  function readArchiveRecovery(identity) {
    const run = store.getPersistedRunSnapshot(identity.projectId, identity.runId);
    const binding = automaticArchiveBinding(run, identity)?.manifest;
    const entry = automaticArchives.get(identity.projectId);
    return binding && entry?.failureId && entry.key === contentRevision({ ...binding, executionId: identity.executionId })
      ? { executionId: identity.executionId, candidateCommit: binding.candidateCommit, failureId: entry.failureId } : null;
  }
  async function downloadPlannedSource(identity, expected) {
    const { projectId, runId, executionId } = identity;
    const run = store.getPersistedRunSnapshot(projectId, runId);
    const archive = automaticArchiveBinding(run, identity, expected);
    if (!archive) {
      const automatic = run.automaticDelivery;
      if (expected || automatic?.executionId === executionId && (automatic.archiveCheckpoint || automatic.archiveRequired
        || sealAutomaticArchives && automatic.status === 'running')) {
        throw new HttpError(409, '源码交付包尚未封存或已不属于当前验收版本。');
      }
      return plannedExecutionService.download(identity);
    }
    const { manifest: binding, checkpoint } = archive;
    const key = contentRevision({ ...binding, executionId });
    const matchesCurrent = () => {
      const current = automaticArchiveBinding(store.getPersistedRunSnapshot(projectId, runId), identity, expected);
      return current && contentRevision({ ...current.manifest, executionId }) === key
        && (!checkpoint || contentRevision(checkpoint.binding) === contentRevision(current.checkpoint?.binding ?? null));
    };
    const cached = automaticArchives.get(projectId);
    if (cached?.key === key && !cached.failureId) {
      const file = await cached.download;
      const { executions } = await plannedExecutionService.list({ projectId, runId });
      const accepted = executions.find(row => row.id === executionId);
      if (!matchesCurrent() || !accepted?.current || !accepted.accepted || accepted.actions?.canDownload !== true
        || accepted.candidateCommit !== binding.candidateCommit || accepted.binding?.planRevision !== binding.planRevision || accepted.binding?.specRevision !== binding.specRevision
        || checkpoint && (accepted.proposalId !== checkpoint.binding.proposalId || accepted.revision !== checkpoint.binding.definitionRevision
          || accepted.binding?.sourceRevision !== checkpoint.binding.sourceRevision || accepted.binding?.sourceGeneration !== checkpoint.binding.sourceGeneration)) {
        throw new HttpError(409, '已封存源码不属于当前可下载版本。');
      }
      return file;
    }

    const entry = { key, download: plannedExecutionService.download(identity).then(file => {
      const checked = inspectDeliveryManifest(file.buffer, file.filename);
      if (!matchesCurrent() || Object.entries(binding).some(([name, value]) => checked.binding[name] !== value)
        || checkpoint?.archiveHash && checked.archiveHash !== checkpoint.archiveHash) {
        throw new HttpError(409, '封存源码与当前验收版本不一致。');
      }
      return { ...file, archiveHash: checked.archiveHash };
    }) };
    // Keep one verified ZIP per project in this service, with a bounded total.
    if (automaticArchives.has(projectId)) automaticArchives.delete(projectId);
    if (automaticArchives.size >= 4) automaticArchives.delete(automaticArchives.keys().next().value);
    automaticArchives.set(projectId, entry);
    try { return await entry.download; }
    catch (error) {
      if (automaticArchives.get(projectId) === entry) {
        if (matchesCurrent()) automaticArchives.set(projectId, { key, failureId: randomUUID() });
        else automaticArchives.delete(projectId);
      }
      throw error;
    }
  }
  const factoryDeletionLocks = new Set();
  function factoryHandoff(project, run) {
    if (!run || run.workflowVersion !== 2 || orchestrator.sourceSuperseded(project, run) || !run.spec || !run.specRevision
      || run.approvals?.spec?.revision !== run.specRevision || contentRevision(run.spec) !== run.specRevision) return { available: false };
    const persisted = store.getPersistedRunSnapshot(project.id, run.id);
    if (persisted.specRevision !== run.specRevision || persisted.approvals?.spec?.revision !== run.specRevision) return { available: false };
    return { available: true, runId: run.id, specRevision: run.specRevision, title: run.spec.title || project.name };
  }
  let closing;
  const publicDir = path.resolve(options.publicDir ?? path.join(ROOT, 'public'));
  function beginTeamAudit(request, response, actor, target) {
    const requestId = randomUUID(); teamAccess.audit({ requestId, actor, action: `request.${request.method}`, target, status: 0 });
    response.setHeader('X-Request-Id', requestId);
    response.once('finish', () => { try { teamAccess.audit({ requestId, actor, action: 'request.finished', target, status: response.statusCode }); } catch { console.error('[team] 操作结果审计未能写入，请核对已有请求记录。'); } });
    return { requestId };
  }
  const server = http.createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    try {
      const url = new URL(request.url, 'http://localhost');
      let segments;
      try { segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); }
      catch { throw new HttpError(400, '网址编码无效。'); }
      const method = request.method;
      if (segments[0] === 'api') {
        responseRedactors.set(response, value => agentSettings.redact(value));
        if (closing) throw new HttpError(503, '工作台正在停止，请稍后重新连接。');
        // No cross-site mutations to a local workspace. The app uses same-origin JSON.
        if (method !== 'GET' && method !== 'HEAD' && request.headers.origin) {
          let origin;
          try { origin = new URL(request.headers.origin); } catch { throw new HttpError(403, '请求来源无效。'); }
          if (origin.host !== request.headers.host || !['http:', 'https:'].includes(origin.protocol)) throw new HttpError(403, '请从本地工作台发起操作。');
        }
        if (segments[1] === 'team') {
          requireLocalExecutionRequest(request, server);
          const auditContext = teamAccess && !['GET', 'HEAD'].includes(method) ? beginTeamAudit(request, response, teamAccess.identity(request.headers.cookie), url.pathname.slice(0, 1000)) : {};
          if (segments.length === 3 && segments[2] === 'session' && method === 'GET') return respond(response, 200, { enabled: !!teamAccess, setupRequired: teamAccess?.setupRequired() ?? false, user: teamAccess?.identity(request.headers.cookie) ?? null });
          if (!teamAccess) throw new HttpError(404, '团队登录尚未启用。');
          if (segments.length === 3 && ['setup', 'login'].includes(segments[2]) && method === 'POST') {
            const result = await teamAccess[segments[2]](await readJson(request), auditContext);
            if (result.rejected) throw new HttpError(401, '账号或密码无效。');
            return respond(response, segments[2] === 'setup' ? 201 : 200, { user: result.user }, undefined, { 'Set-Cookie': result.cookie });
          }
          if (segments.length === 3 && segments[2] === 'logout' && method === 'POST') {
            dataFields(await readJson(request), []); const result = teamAccess.logout(request.headers.cookie, auditContext); return respond(response, 200, { loggedOut: true }, undefined, { 'Set-Cookie': result.cookie });
          }
          if (segments.length === 3 && segments[2] === 'members') {
            if (method === 'GET') return respond(response, 200, { members: teamAccess.listMembers(request.headers.cookie) });
            if (method === 'POST') return respond(response, 201, { member: await teamAccess.createMember(request.headers.cookie, await readJson(request), auditContext) });
          }
          if (segments.length === 4 && segments[2] === 'members' && method === 'PATCH') return respond(response, 200, { member: teamAccess.updateMember(request.headers.cookie, segments[3], await readJson(request), auditContext) });
          if (segments.length === 3 && segments[2] === 'audit' && method === 'GET') return respond(response, 200, teamAccess.events(request.headers.cookie, Number(url.searchParams.get('after') ?? '0')));
          throw new HttpError(404, '未找到该账号接口。');
        }
        if (method === 'GET' && segments.length === 2 && segments[1] === 'health') {
          const config = planner.getModelConfig();
          return respond(response, 200, { ok: true, teamAccess: { enabled: !!teamAccess }, verificationPlanning: { available: !!verificationPlanningService, phase: 'definition_only', failureRecovery: !!verificationPlanningService }, plannedExecution: { available: !!plannedExecutionService && !!verificationPlanningService, profile: 'planned-web-v1' }, localEvolution: { available: !!localReleasesService && !!evolutionService && !!plannedDatasetService }, platformDefaults: { ...PLATFORM_DEFAULTS, stack: { ...DEFAULT_STACK } }, model: { configured: config.configured, model: config.model ?? '' },
            engineeringRoleRevision: { available: true, version: 1 },
            agentSettings: { available: true, version: 1 },
            engineeringRouteContractRevision: { available: true, version: 1 },
            planningIssueConversation: { available: true, version: 3 },
            specificationMeeting: { available: true, version: 3, adapter: 'offline_fixture',
              modelReview: { ...meetingModelReadiness(resolveMeetingModel), specificationRepairMaxAttempts: SPECIFICATION_REPAIR_MAX_ATTEMPTS } },
            automaticDelivery: options.candidateDeliveryEnabled === true ? candidateDelivery.readiness()
              : { available: automaticDelivery.available, ...automaticDelivery.readiness(), ...AUTOMATIC_BUDGET,
                developmentTimeoutMs: plannedExecutionService?.timeoutMs },
            agenticDelivery: { ...agenticDelivery.readiness(), default: agenticDefault },
            modelPlanning: { engineeringMaxCalls: orchestrator.engineeringMaxCalls, engineeringCallLimit: orchestrator.engineeringMaxCalls !== null, engineeringTimeoutMs: orchestrator.engineeringTimeoutMs,
              engineeringTotalTimeoutMs: orchestrator.engineeringTotalTimeoutMs,
              specificationMaxCalls: orchestrator.specificationMaxCalls, specificationCallLimit: orchestrator.specificationMaxCalls !== null, specificationTimeoutMs: orchestrator.specificationTimeoutMs },
            factoryWorkbench: { available: !teamAccess, version: FACTORY_VERSION },
            supportedFormats: ['.md', '.txt', '.docx'] });
        }
        if (teamAccess) {
          requireLocalExecutionRequest(request, server); const actor = teamAccess.requireRole(request.headers.cookie, ['owner', 'reviewer', 'observer']);
          requestChecks.set(request, () => teamAccess.requireRole(request.headers.cookie, [actor.role]));
          if (!['GET', 'HEAD'].includes(method)) {
            const { requestId } = beginTeamAudit(request, response, actor, url.pathname.slice(0, 1000));
            let permitted = actor.role === 'owner', action = method;
            if (actor.role === 'reviewer' && method === 'POST') {
              if (segments.length === 6 && segments[1] === 'projects' && segments[3] === 'runs' && segments[5] === 'action') {
                const body = await readJson(request); action = typeof body.action === 'string' ? body.action : method;
                permitted = ['approve_spec', 'reject_spec', 'approve_plan', 'reject_plan'].includes(action);
              } else permitted = segments.length === 8 && segments[1] === 'projects' && segments[3] === 'runs' && ['verification-plans', 'evolutions'].includes(segments[5]) && ['approve', 'reject'].includes(segments[7]);
            }
            if (!permitted) teamAccess.audit({ requestId, actor, action: 'request.denied', target: url.pathname.slice(0, 1000), status: 403 });
            if (!permitted) throw new HttpError(403, '当前角色只可查看；评审者可确认或驳回规格、计划、测试定义及迁移描述，开发和需求变更由负责人执行。');
          }
        }
        if (segments[1] === 'agent-settings' && segments.length === 2) {
          requireLocalExecutionRequest(request, server);
          if (teamAccess) teamAccess.requireRole(request.headers.cookie, ['owner']);
          if (method === 'GET') return respond(response, 200, agentSettings.view());
          if (method === 'PUT') return respond(response, 200, await agentSettings.save(await readJson(request)));
          throw new HttpError(405, '该接口仅支持读取和保存配置。');
        }
        if (segments[1] === 'agent-settings' && segments[2] === 'test' && segments.length === 3) {
          requireLocalExecutionRequest(request, server);
          if (teamAccess) teamAccess.requireRole(request.headers.cookie, ['owner']);
          if (method !== 'POST') throw new HttpError(405, '连通测试仅支持 POST 请求。');
          const body = await readJson(request);
          const providerId = typeof body?.providerId === 'string' ? body.providerId.trim() : '';
          let targetConfig;
          if (providerId && !body?.baseUrl && !body?.model) {
            targetConfig = agentSettings.resolveProvider(providerId);
          } else {
            const existing = providerId ? (() => { try { return agentSettings.resolveProvider(providerId); } catch { return null; } })() : null;
            const baseUrl = typeof body?.baseUrl === 'string' ? body.baseUrl.trim() : existing?.baseUrl || '';
            const model = typeof body?.model === 'string' ? body.model.trim() : existing?.model || '';
            const suppliedKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
            const apiKey = body?.clearKey ? '' : (suppliedKey || existing?.apiKey || '');
            const jsonMode = body?.jsonMode === undefined ? (existing?.jsonMode ?? true) : Boolean(body.jsonMode);
            const thinking = typeof body?.thinking === 'string' ? body.thinking : (existing?.thinking || '');
            if (!baseUrl || !model) throw new HttpError(400, '请先填写 API 基础地址与模型名称再测试连通性。');
            targetConfig = { baseUrl, model, apiKey, jsonMode, thinking: thinking || undefined };
          }
          const startedAt = Date.now();
          try {
            const llm = createAgenticLlm({
              config: targetConfig,
              fetchImpl: options.agentSettingsTestFetch ?? fetch,
            });
            const res = await llm.chat({
              messages: [{ role: 'user', content: 'Reply with OK only.' }],
              maxOutputTokens: 16,
              temperature: 0,
              signal: AbortSignal.timeout(15_000),
              role: 'connectivity-test',
              purpose: 'connectivity_test',
            });
            const replyPreview = String(res.content || '').trim().slice(0, 60) || 'OK';
            return respond(response, 200, {
              ok: true,
              model: targetConfig.model,
              latencyMs: Date.now() - startedAt,
              replyPreview: agentSettings.redact(replyPreview),
            });
          } catch (cause) {
            const rawMsg = cause instanceof Error ? cause.message : String(cause);
            const safeMsg = targetConfig.apiKey
              ? agentSettings.redact(rawMsg).split(targetConfig.apiKey).join('[已隐藏密钥]')
              : agentSettings.redact(rawMsg);
            return respond(response, 200, {
              ok: false,
              model: targetConfig.model,
              latencyMs: Date.now() - startedAt,
              error: safeMsg || '模型服务连接失败。',
            });
          }
        }
        if (segments[1] === 'mcp-servers' && segments.length === 2) {
          requireLocalExecutionRequest(request, server);
          if (teamAccess) teamAccess.requireRole(request.headers.cookie, ['owner']);
          if (method === 'GET') return respond(response, 200, mcpStore.view());
          if (method === 'PUT') return respond(response, 200, await mcpStore.save(await readJson(request)));
          throw new HttpError(405, '该接口仅支持读取和保存 MCP 配置。');
        }
        if (segments[1] === 'mcp-servers' && segments[2] === 'test' && segments.length === 3) {
          requireLocalExecutionRequest(request, server);
          if (teamAccess) teamAccess.requireRole(request.headers.cookie, ['owner']);
          if (method !== 'POST') throw new HttpError(405, 'MCP 连通测试仅支持 POST 请求。');
          const body = await readJson(request);
          const serverId = typeof body?.serverId === 'string' ? body.serverId.trim() : '';
          let target;
          let savedRow = null;
          if (serverId) {
            try { savedRow = mcpStore.resolveServer(serverId); } catch { savedRow = null; }
          }
          if (savedRow && !body?.transport && !body?.url && !body?.command) {
            target = savedRow;
          } else {
            const transport = body?.transport === 'stdio' ? 'stdio' : body?.transport === 'http' ? 'http' : (savedRow?.transport || 'http');
            if (transport === 'http') {
              const url = typeof body?.url === 'string' && body.url.trim() ? body.url.trim() : (savedRow?.url || '');
              if (!url) throw new HttpError(400, '请先填写 MCP 服务地址。');
              const suppliedToken = typeof body?.bearerToken === 'string' ? body.bearerToken.trim() : '';
              const bearerToken = body?.clearToken ? '' : (suppliedToken || savedRow?.bearerToken || '');
              target = { transport: 'http', url, bearerToken };
            } else {
              const command = typeof body?.command === 'string' && body.command.trim() ? body.command.trim() : (savedRow?.command || '');
              if (!command) throw new HttpError(400, '请先填写 Stdio 启动命令。');
              const args = Array.isArray(body?.args) ? body.args.map(String) : (savedRow?.args || []);
              const mergedEnv = { ...(savedRow?.env || {}) };
              if (body?.env && typeof body.env === 'object' && !Array.isArray(body.env)) {
                for (const [k, v] of Object.entries(body.env)) {
                  if (typeof v === 'string' && v.trim()) mergedEnv[k] = v.trim();
                }
              }
              target = { transport: 'stdio', command, args, env: mergedEnv };
            }
          }
          const scrubLocal = msg => {
            let out = mcpStore.redact(String(msg || ''));
            if (target.bearerToken) out = out.split(target.bearerToken).join('[已隐藏密钥]');
            if (target.env) {
              for (const val of Object.values(target.env)) {
                if (val && val.length >= 4) out = out.split(val).join('[已隐藏密钥]');
              }
            }
            return out;
          };
          try {
            const probe = await probeMcpServer(target, {
              fetchImpl: options.mcpTestFetch ?? fetch,
              spawnImpl: options.mcpSpawnImpl,
            });
            const safeProbe = {
              ok: true,
              latencyMs: probe.latencyMs,
              serverName: scrubLocal(probe.serverName),
              serverVersion: scrubLocal(probe.serverVersion),
              toolCount: probe.toolCount,
              tools: probe.tools.map(t => ({ name: scrubLocal(t.name), description: scrubLocal(t.description) })),
              testedAt: probe.testedAt,
            };
            const snapshot = savedRow ? await mcpStore.recordTestResult(savedRow.id, safeProbe) : null;
            return respond(response, 200, { ...safeProbe, ...(snapshot ? { snapshot } : {}) });
          } catch (cause) {
            const errText = scrubLocal(cause instanceof Error ? cause.message : String(cause));
            const failResult = { ok: false, latencyMs: 0, toolCount: 0, tools: [], error: errText, testedAt: new Date().toISOString() };
            const snapshot = savedRow ? await mcpStore.recordTestResult(savedRow.id, failResult) : null;
            return respond(response, 200, { ...failResult, ...(snapshot ? { snapshot } : {}) });
          }
        }
        if (segments[1] === 'mcp-servers' && segments[2] === 'call' && segments.length === 3) {
          requireLocalExecutionRequest(request, server);
          if (teamAccess) teamAccess.requireRole(request.headers.cookie, ['owner']);
          if (method !== 'POST') throw new HttpError(405, '工具试运行仅支持 POST 请求。');
          const body = await readJson(request);
          const serverId = typeof body?.serverId === 'string' ? body.serverId.trim() : '';
          const toolName = typeof body?.toolName === 'string' ? body.toolName.trim() : '';
          if (!serverId || !toolName) throw new HttpError(400, '请指定 MCP 服务器与工具名称。');
          const target = mcpStore.resolveServer(serverId);
          if (!target.enabled) throw new HttpError(409, '该 MCP 服务器当前已停用，请先启用后再调用。');
          const toolArgs = body?.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments) ? body.arguments : {};
          const scrubLocal = val => {
            let out = mcpStore.redact(typeof val === 'string' ? val : JSON.stringify(val));
            if (target.bearerToken) out = out.split(target.bearerToken).join('[已隐藏密钥]');
            if (target.env) {
              for (const v of Object.values(target.env)) {
                if (v && v.length >= 4) out = out.split(v).join('[已隐藏密钥]');
              }
            }
            return out;
          };
          try {
            const result = await callMcpTool(target, { name: toolName, arguments: toolArgs }, {
              fetchImpl: options.mcpTestFetch ?? fetch,
              spawnImpl: options.mcpSpawnImpl,
            });
            return respond(response, 200, {
              ok: result.ok,
              latencyMs: result.latencyMs,
              isError: result.isError,
              content: JSON.parse(scrubLocal(result.content ?? [])),
            });
          } catch (cause) {
            return respond(response, 200, {
              ok: false,
              isError: true,
              error: scrubLocal(cause instanceof Error ? cause.message : String(cause)),
            });
          }
        }
        if (segments[1] !== 'projects') throw new HttpError(404, '未找到该接口。');
        if (segments.length === 2) {
          if (method === 'GET') return respond(response, 200, { projects: store.list() });
          if (method === 'POST') {
            const project = await store.create(parseDocument(await readJson(request)));
            return respond(response, 201, { project: { ...project, ...projectSourceVersion(project.id) } });
          }
          throw new HttpError(405, '该接口不支持此请求方法。');
        }
        const projectId = segments[2];
        if (!['GET', 'HEAD'].includes(method) && candidateDelivery.ownsProject(projectId)) {
          const savingInput = segments[3] === 'changes' && (segments.length === 4 || segments.length === 5 && segments[4] === 'parse');
          const stopping = method === 'POST' && segments[3] === 'runs' && segments[5] === 'automatic-delivery'
            && segments.length === 7 && segments[6] === 'stop';
          if (!savingInput && !stopping) throw new HttpError(409, '当前项目正在自动交付，操作将在本次运行结束后开放。');
        }
        if (segments[3] === 'factory') {
          requireLocalExecutionRequest(request, server);
          if (teamAccess) throw new HttpError(403, 'Factory 原生工作台仅支持当前 Windows 或系统用户的本机单人模式。');
          const project = store.get(projectId);
          if (segments.length === 4 && method === 'GET') {
            const runId = url.searchParams.get('run');
            const run = runId ? store.getRun(projectId, runId).run : project.runs.at(-1);
            let result, resultError;
            try { result = run && await factoryWorkbench.result?.(projectId, run.id); }
            catch { resultError = '无法读取规格交接记录。可在原生 Runs 中查看工作流。'; }
            return respond(response, 200, { project: { id: project.id, name: project.name },
              factory: factoryWorkbench.status(projectId), handoff: factoryHandoff(project, run), ...(result ? { result } : {}),
              ...(resultError ? { resultError } : {}) });
          }
          if (segments.length !== 5 || method !== 'POST') throw new HttpError(404, '未找到该 Factory 操作。');
          const body = await readJson(request);
          if (segments[4] === 'start') {
            dataFields(body, Object.hasOwn(body, 'repositoryPath') ? ['confirmedLocalExecution', 'repositoryPath'] : ['confirmedLocalExecution']);
            if (body.confirmedLocalExecution !== true || Object.hasOwn(body, 'repositoryPath')
              && (typeof body.repositoryPath !== 'string' || !path.isAbsolute(body.repositoryPath) || body.repositoryPath.length > 4096 || body.repositoryPath.includes('\0'))) {
              throw new HttpError(400, '请确认本机 CLI 权限，并填写有效的 Git 仓库绝对路径或留空。');
            }
            if (closing) throw new HttpError(503, '工作台正在停止，请稍后重新连接。');
            if (factoryDeletionLocks.has(projectId)) throw new HttpError(409, '项目正在删除，无法启动 Factory。');
            store.get(projectId);
            return respond(response, 200, { factory: await factoryWorkbench.start(projectId, { repositoryPath: body.repositoryPath }) });
          }
          if (segments[4] === 'stop') {
            dataFields(body, []);
            return respond(response, 200, { factory: await factoryWorkbench.stop(projectId) });
          }
          if (['plan', 'start-workflow'].includes(segments[4])) {
            const planning = segments[4] === 'plan';
            dataFields(body, ['runId', 'specRevision', ...(planning ? ['modelUsageConfirmed'] : ['nativeRunId', 'confirmedLocalExecution'])]);
            const confirmed = planning ? body.modelUsageConfirmed === true : body.confirmedLocalExecution === true
              && Number.isSafeInteger(body.nativeRunId) && body.nativeRunId >= 1;
            if (typeof body.runId !== 'string' || typeof body.specRevision !== 'string' || !confirmed) {
              throw new HttpError(400, '请确认 Factory 将调用已有 Agent，并提交当前规格版本。');
            }
            const { run } = store.getRun(projectId, body.runId);
            const handoff = factoryHandoff(project, run);
            if (!handoff.available || handoff.specRevision !== body.specRevision) throw new HttpError(409, '该设计规格未确认或已失效，请刷新当前版本。');
            const assertCurrent = () => {
              if (closing) throw new HttpError(503, '工作台正在停止，请稍后重新连接。');
              const current = store.getRun(projectId, run.id);
              const currentHandoff = factoryHandoff(current.project, current.run);
              if (currentHandoff.specRevision !== body.specRevision) throw new HttpError(409, '该设计规格已失效，请刷新当前版本。');
            };
            assertCurrent();
            if (!planning) {
              await factoryWorkbench.startWorkflow(projectId, { runId: run.id, specRevision: handoff.specRevision, nativeRunId: body.nativeRunId, assertCurrent });
              return respond(response, 202, { handoff });
            }
            const objective = '根据以下已确认设计规格生成开发任务、依赖、角色和验收条件。\n\n'
              + 'Taskflow 运行 ' + run.id + ' / 规格版本 ' + handoff.specRevision + '\n\n' + orchestrator.renderSpec(run.spec);
            return respond(response, 202, { run: await factoryWorkbench.plan(projectId, { objective, runId: run.id, specRevision: handoff.specRevision, assertCurrent }), handoff });
          }
          throw new HttpError(404, '未找到该 Factory 操作。');
        }
        if (!['GET', 'HEAD'].includes(method) && automaticDelivery.ownsProject(projectId)) {
          const savingInput = segments[3] === 'changes' && (segments.length === 4 || segments.length === 5 && segments[4] === 'parse');
          const stoppingExecution = segments[3] === 'runs' && segments[5] === 'development-executions' && segments.length === 8 && segments[7] === 'cancel';
          const stoppingAutomatic = segments[3] === 'runs' && segments[5] === 'automatic-delivery' && segments.length === 7 && segments[6] === 'stop' && method === 'POST';
          const planningAction = segments[3] === 'runs' && segments.length === 6 && segments[5] === 'action' && method === 'POST';
          if (!savingInput && !stoppingExecution && !stoppingAutomatic && !planningAction) throw new HttpError(409, '当前项目正在自动交付，操作将在本次运行结束后开放。');
        }
        if (segments[3] === 'local-releases') {
          requireLocalExecutionRequest(request, server); store.get(projectId);
          if (!localReleasesService) throw new HttpError(404, '当前服务尚未开放本机业务版本。');
          const assertAccess = () => { requireLocalExecutionRequest(request, server); requestChecks.get(request)?.(); if (teamAccess) teamAccess.requireRole(request.headers.cookie, method === 'GET' ? ['owner', 'reviewer', 'observer'] : ['owner']); return true; };
          if (segments.length === 4 && method === 'GET') {
            const result = await localReleasesService.list({ projectId }, { assertAccess }); assertAccess(); const owner = !teamAccess || teamAccess.identity(request.headers.cookie)?.role === 'owner';
            return respond(response, 200, { ...result, capabilities: { canActivate: owner }, releases: result.releases.map(row => ({ ...row, actions: Object.fromEntries(Object.entries(row.actions ?? {}).map(([key, value]) => [key, owner && value === true])) })) });
          }
          if (segments.length === 5 && segments[4] === 'activate' && method === 'POST') {
            const body = dataFields(await readJson(request), ['runId', 'executionId', 'expectedReleaseId', 'expectedDataGeneration']); assertAccess(); store.getRun(projectId, body.runId);
            return respond(response, 200, await localReleasesService.activate({ projectId, ...body }, { assertAccess }));
          }
          if (segments.length === 6 && ['start', 'stop', 'rollback'].includes(segments[5]) && method === 'POST') {
            const action = segments[5], body = dataFields(await readJson(request), action === 'stop' ? [] : action === 'start' ? ['expectedDataGeneration'] : ['expectedDataGeneration', 'reason']); assertAccess();
            return respond(response, 200, await localReleasesService[action]({ projectId, releaseId: segments[4], ...body }, { assertAccess }));
          }
          throw new HttpError(404, '未找到该本机业务版本操作。');
        }
        if (segments.length === 3 && method === 'DELETE') {
          requireLocalExecutionRequest(request, server);
          const body = exactFields(await readJson(request), ['confirmationName']);
          if (factoryDeletionLocks.has(projectId)) throw new HttpError(409, '项目正在删除。');
          factoryDeletionLocks.add(projectId);
          try {
            const result = await orchestrator.withProjectCheckpoint(projectId, async () => {
              if (store.get(projectId).runs.some(run => run.status === 'running')) throw new HttpError(409, '项目仍在运行，请等待阶段结束后再删除。');
              const remove = () => {
                const publish = () => {
                  if (typeof plannedExecutionService?.withProjectCheckpoint !== 'function') throw new HttpError(409, '无法核对研发执行状态，暂不能删除项目。');
                  return plannedExecutionService.withProjectCheckpoint(projectId, () => {
                    if (factoryWorkbench.hasActivity(projectId)) throw new HttpError(409, '请先停止该项目的 Factory 工作台再删除。');
                    return store.remove(projectId, body.confirmationName);
                  });
                };
                if (verificationPlanningService === null) return publish();
                if (typeof verificationPlanningService?.withProjectCheckpoint !== 'function') throw new HttpError(409, '无法确认测试提案状态，暂不能删除项目。');
                return verificationPlanningService.withProjectCheckpoint(projectId, publish);
              };
              if (executionService === null) return remove();
              if (typeof executionService?.withProjectCheckpoint !== 'function') throw new HttpError(409, '无法确认代码执行和预览状态，暂不能删除项目。');
              return executionService.withProjectCheckpoint(projectId, remove);
            });
            return respond(response, 200, result);
          } finally { factoryDeletionLocks.delete(projectId); }
        }
        if (segments.length === 3 && method === 'GET') {
          const project = store.get(projectId);
          const runs = await Promise.all(project.runs.map(run => ['candidate', 'agentic'].includes(run.automaticDelivery?.engine) ? run : orchestrator.describeRun(project, run)));
          return respond(response, 200, { project: { ...project, ...projectSourceVersion(project.id), runs } });
        }
        if (segments[3] === 'changes') {
          requireLocalExecutionRequest(request, server); store.get(projectId);
          if (!sourceChangeService) throw new HttpError(404, '当前服务尚未开放需求输入变更。');
          if (segments.length === 4 && method === 'GET') {
            const changes = await sourceChangeService.list({ projectId });
            const current = store.getSourceVersion(projectId), project = store.getPersistedProject(projectId);
            return respond(response, 200, { current, versions: project.sourceVersions ?? [{ ...current, at: project.createdAt, changeId: null }],
              changes, capabilities: { canApply: typeof executionService?.withProjectCheckpoint === 'function' && typeof verificationPlanningService?.withProjectCheckpoint === 'function' && typeof plannedExecutionService?.withProjectCheckpoint === 'function',
                ...(typeof executionService?.withProjectCheckpoint === 'function' && typeof verificationPlanningService?.withProjectCheckpoint === 'function' && typeof plannedExecutionService?.withProjectCheckpoint === 'function' ? {} : { reason: '执行或测试提案服务无法确认安全检查点，暂时只允许保存待应用变更。' }) } });
          }
          if (segments.length === 4 && method === 'POST') {
            const body = dataFields(await readJson(request), ['baseRevision', 'source', 'reason', 'kind', 'requestKey']);
            return respond(response, 201, { change: await sourceChangeService.request({ ...body, projectId }) });
          }
          if (segments.length === 5 && segments[4] === 'parse' && method === 'POST') {
            const input = await readJson(request), body = dataFields(input, Object.hasOwn(input, 'fileBase64') ? ['filename', 'fileBase64'] : ['filename', 'content']);
            return respond(response, 200, { source: parseDocument(body).source });
          }
          if (segments.length === 6 && segments[5] === 'apply' && method === 'POST') {
            const body = dataFields(await readJson(request), ['baseRevision', 'generation']);
            return respond(response, 200, { change: await sourceChangeService.apply({ ...body, projectId, changeId: segments[4] }) });
          }
          throw new HttpError(['GET', 'POST'].includes(method) ? 404 : 405, '未找到该变更接口或请求方法不受支持。');
        }
        if (segments[3] !== 'runs') throw new HttpError(404, '未找到该接口。');
        if (segments.length === 4 && method === 'POST') {
          const input = await readJson(request);
          if (!Object.hasOwn(input, 'automaticDelivery')) return respond(response, 201, { run: await orchestrator.createRun(projectId, input) });
          requireLocalExecutionRequest(request, server);
          const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
          const requestedEngine = input.automaticDelivery?.engine;
          const useAgentic = requestedEngine === 'agentic'
            || (requestedEngine !== 'legacy' && (options.agenticDeliveryEnabled === true || agenticDefault));
          const workflow = useAgentic ? agenticDelivery : options.candidateDeliveryEnabled === true ? candidateDelivery : automaticDelivery;
          return respond(response, 201, { run: await workflow.start(projectId, input, subject) });
        }
        const runId = segments[4];
        const { project, run } = store.getRun(projectId, runId);
        if (run.automaticDelivery?.engine === 'agentic') {
          if (segments.length === 5 && method === 'GET') return respond(response, 200, { run });
          if (segments.length === 7 && segments[5] === 'artifacts' && method === 'GET') {
            const artifact = (run.artifacts || []).find(item => item.name === segments[6]);
            if (!artifact) throw new HttpError(404, '产物尚未生成或不存在。');
            const headers = url.searchParams.get('download') === '1' ? { 'Content-Disposition': `attachment; filename="${artifact.name}"` } : {};
            return respond(response, 200, artifact.content, artifact.name.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8', headers);
          }
          if (segments[5] === 'automatic-delivery') {
            requireLocalExecutionRequest(request, server);
            if (segments.length === 6 && method === 'GET') {
              const mayStop = !teamAccess || teamAccess.identity(request.headers.cookie)?.role === 'owner';
              return respond(response, 200, await agenticDelivery.status(project, run, { mayStop }));
            }
            if (segments.length === 7 && segments[6] === 'stop' && method === 'POST') {
              dataFields(await readJson(request), []);
              const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
              return respond(response, 202, await agenticDelivery.stop(projectId, runId, subject));
            }
            if (segments.length === 7 && segments[6] === 'download' && method === 'GET') {
              const file = await agenticDelivery.download(project, run);
              return respond(response, 200, file.bytes, 'application/zip', { 'Content-Disposition':
                "attachment; filename=\"delivery.zip\"; filename*=UTF-8''" + encodeURIComponent(file.filename) });
            }
            if (segments.length === 7 && segments[6] === 'verify-archive' && method === 'POST') {
              return respond(response, 200, await agenticDelivery.verifyArchive(project, run));
            }
            if (segments.length === 7 && segments[6] === 'preview' && method === 'POST') {
              const file = await agenticDelivery.download(project, run);
              const preview = await startLivePreview({ dataDir: store.directory, runId: run.id, zipBytes: file.bytes });
              return respond(response, 200, preview);
            }
          }
          throw new HttpError(404, '该 Agentic 自动交付运行只提供进度、停止、归档复验和正式源码下载。');
        }
        if (run.automaticDelivery?.engine === 'candidate') {
          if (segments.length === 5 && method === 'GET') return respond(response, 200, { run });
          if (segments[5] === 'automatic-delivery') {
            requireLocalExecutionRequest(request, server);
            if (segments.length === 6 && method === 'GET') {
              const mayStop = !teamAccess || teamAccess.identity(request.headers.cookie)?.role === 'owner';
              return respond(response, 200, await candidateDelivery.status(project, run, { mayStop }));
            }
            if (segments.length === 7 && segments[6] === 'stop' && method === 'POST') {
              dataFields(await readJson(request), []);
              const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
              return respond(response, 202, await candidateDelivery.stop(projectId, runId, subject));
            }
            if (segments.length === 7 && segments[6] === 'download' && method === 'GET') {
              const file = await candidateDelivery.download(project, run);
              return respond(response, 200, file.bytes, 'application/zip', { 'Content-Disposition':
                "attachment; filename=\"delivery.zip\"; filename*=UTF-8''" + encodeURIComponent(file.filename) });
            }
          }
          throw new HttpError(404, '该自动交付运行只提供进度、停止和正式源码下载。');
        }
        if (segments.length === 5 && method === 'GET') return respond(response, 200, { run: await orchestrator.describeRun(project, run) });
        if (segments.length === 6 && segments[5] === 'automatic-delivery' && method === 'GET') {
          requireLocalExecutionRequest(request, server);
          const mayStop = !teamAccess || teamAccess.identity(request.headers.cookie)?.role === 'owner';
          return respond(response, 200, await automaticDelivery.status(project, run, { mayStop }));
        }
        if (segments.length === 7 && segments[5] === 'automatic-delivery' && segments[6] === 'stop' && method === 'POST') {
          requireLocalExecutionRequest(request, server);
          dataFields(await readJson(request), []);
          const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
          return respond(response, 202, await automaticDelivery.requestStop(projectId, runId, subject));
        }
        if (segments.length === 7 && segments[5] === 'automatic-delivery' && segments[6] === 'retry-from-failure' && method === 'POST') {
          requireLocalExecutionRequest(request, server);
          const input = dataFields(await readJson(request), ['revision', 'modelUsageConfirmed']);
          const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
          return respond(response, 202, await automaticDelivery.retryFromFailure(projectId, runId, input, subject));
        }
        if (segments.length === 7 && segments[5] === 'automatic-delivery' && segments[6] === 'retry-verification' && method === 'POST') {
          requireLocalExecutionRequest(request, server);
          const body = await readJson(request);
          const allowed = ['modelUsageConfirmed', 'planRevision', 'updatedAt'];
          if (body && Object.hasOwn(body, 'mode')) allowed.push('mode');
          const input = dataFields(body, allowed);
          const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
          return respond(response, 202, await automaticDelivery.retryVerification(projectId, runId, input, subject));
        }
        if (segments.length === 7 && segments[5] === 'automatic-delivery' && segments[6] === 'retry-development' && method === 'POST') {
          requireLocalExecutionRequest(request, server);
          const body = await readJson(request);
          const input = dataFields(body, ['modelUsageConfirmed', 'executionId', 'planRevision', 'updatedAt', ...(Object.hasOwn(body, 'repairAdvice') ? ['repairAdvice'] : [])]);
          const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
          return respond(response, 202, await automaticDelivery.retryDevelopment(projectId, runId, input, subject));
        }
        if (segments[5] === 'simulations') {
          requireLocalExecutionRequest(request, server);
          if (segments.length === 6 && method === 'GET') {
            let reason = '';
            try { simulationService.binding(projectId, runId); simulationService.assertIdle(projectId); }
            catch (error) { reason = error.message; }
            return respond(response, 200, { runs: simulationService.list(projectId, runId), canStart: !reason, reason });
          }
          if (segments.length === 6 && method === 'POST') return respond(response, 202, { simulation: await simulationService.start(projectId, runId, await readJson(request)) });
          if (segments.length === 8 && segments[7] === 'action' && method === 'POST') return respond(response, 200, {
            simulation: await simulationService.action(projectId, runId, segments[6], await readJson(request)),
          });
          if (segments.length === 8 && segments[7] === 'download' && method === 'GET') {
            const simulation = simulationService.list(projectId, runId).find(item => item.id === segments[6]);
            if (!simulation) throw new HttpError(404, '未找到模拟记录。');
            return respond(response, 200, { kind: 'simulation', realAcceptance: false, simulation }, 'application/json; charset=utf-8', {
              'Content-Disposition': 'attachment; filename="simulated-task-history.json"',
            });
          }
          throw new HttpError(404, '未找到该模拟编排接口。');
        }
        if (segments[5] === 'evolutions') {
          requireLocalExecutionRequest(request, server);
          if (!evolutionService) throw new HttpError(404, '当前服务尚未开放已有数据演进。');
          const assertAccess = () => { requireLocalExecutionRequest(request, server); requestChecks.get(request)?.(); if (teamAccess) teamAccess.requireRole(request.headers.cookie, method === 'GET' ? ['owner', 'reviewer', 'observer'] : ['approve', 'reject'].includes(segments[7]) ? ['owner', 'reviewer'] : ['owner']); return true; };
          const identity = { projectId, runId };
          if (segments.length === 6 && method === 'GET') {
            assertAccess(); const result = await evolutionService.list(identity); assertAccess(); const role = teamAccess?.identity(request.headers.cookie)?.role ?? 'owner';
            return respond(response, 200, { ...result, capabilities: { canPrepare: role === 'owner' }, evolutions: result.evolutions.map(row => ({ ...row,
              actions: Object.fromEntries(Object.entries(row.actions ?? {}).map(([key, value]) => [key, value === true && (key === 'canApprove' ? ['owner', 'reviewer'].includes(role) : role === 'owner')])) })) });
          }
          if (segments.length === 6 && method === 'POST') {
            const body = dataFields(await readJson(request), ['releaseId', 'proposalId', 'definitionRevision', 'expectedSourceRevision', 'expectedSourceGeneration', 'requestKey', 'reason']); assertAccess();
            return respond(response, 200, await evolutionService.prepare({ ...identity, ...body }, { assertAccess }));
          }
          if (segments.length === 8 && method === 'POST') {
            const action = segments[7], fields = { revise: ['revision', 'migration', 'reason'], approve: ['revision', 'feedback'], reject: ['revision', 'feedback'], start: ['revision', 'contractRevision'], activate: ['revision'] }[action];
            if (!fields || typeof evolutionService[action] !== 'function') throw new HttpError(404, '未找到该演进操作。');
            const body = dataFields(await readJson(request), fields); assertAccess();
            return respond(response, action === 'start' ? 202 : 200, await evolutionService[action]({ ...identity, evolutionId: segments[6], ...body }, { assertAccess,
              ...(action === 'start' ? { subject: teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject() } : {}) }));
          }
          throw new HttpError(404, '未找到该演进接口。');
        }
        if (segments[5] === 'development-executions') {
          requireLocalExecutionRequest(request, server);
          if (!plannedExecutionService) throw new HttpError(404, '当前服务尚未开放按规划研发。');
          const identity = { projectId, runId };
          if (segments.length === 6 && method === 'GET') return respond(response, 200, await plannedExecutionService.list(identity));
          if (segments.length === 8 && segments[7] === 'retry-evidence' && method === 'GET') {
            const assertAccess = () => { requestChecks.get(request)?.(); return true; };
            assertAccess();
            return respond(response, 200, await plannedExecutionService.inspectRetryEvidence({ ...identity, executionId: segments[6] }, { assertAccess }));
          }
          if (segments.length === 7 && segments[6] === 'start' && method === 'POST') {
            const body = await readJson(request);
            const fields = ['proposalId', 'revision', 'contractRevision'];
            if (Object.hasOwn(body, 'executionRecipeId')) fields.push('executionRecipeId');
            exactFields(body, fields);
            return respond(response, 202, await plannedExecutionService.start({ ...identity, ...body }, { subject: teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject() }));
          }
          if (segments.length === 8 && segments[7] === 'cancel' && method === 'POST') {
            dataFields(await readJson(request), []);
            return respond(response, 200, await plannedExecutionService.cancel({ ...identity, executionId: segments[6] }, { assertAccess: () => { requestChecks.get(request)?.(); return true; } }));
          }
          if (segments.length === 8 && ['pause', 'resume', 'recover'].includes(segments[7]) && method === 'POST') {
            dataFields(await readJson(request), []);
            if (typeof plannedExecutionService[segments[7]] !== 'function') throw new HttpError(409, '当前执行器不支持任务图暂停或继续。');
            return respond(response, segments[7] === 'recover' ? 202 : 200, await plannedExecutionService[segments[7]]({ ...identity, executionId: segments[6] }));
          }
          if (segments.length === 8 && ['preview', 'stop-preview'].includes(segments[7]) && method === 'POST') {
            dataFields(await readJson(request), []);
            const action = segments[7] === 'preview' ? 'preview' : 'stopPreview';
            if (typeof plannedExecutionService[action] !== 'function') throw new HttpError(409, '当前执行器尚不支持运行预览。');
            const assertAccess = () => { requestChecks.get(request)?.(); return true; };
            assertAccess();
            return respond(response, 200, await plannedExecutionService[action]({ ...identity, executionId: segments[6] }, { assertAccess }));
          }
          if (segments.length === 8 && segments[7] === 'revise-checklist' && method === 'POST') {
            dataFields(await readJson(request), []);
            const { executions } = await plannedExecutionService.list(identity);
            const failure = executions.findLast(item => item.current);
            if (!failure || failure.id !== segments[6] || failure.active || failure.status !== 'failed' || failure.failureHelp?.action !== 'review_checklist'
              || failure.binding?.planRevision !== run.planRevision || run.status !== 'succeeded') {
              throw new HttpError(409, '当前执行已经变化，或没有需要修订的验收步骤。请刷新进度。');
            }
            const tasks = structuredClone(run.tasks);
            const stateDependency = failure.failureHelp.code === 'http_state_dependency_missing';
            const dynamicDom = failure.failureHelp.code === 'http_dom_proof_mismatch';
            const deterministic = stateDependency || dynamicDom;
            const target = deterministic ? tasks.find(item => item.id === failure.failureHelp.taskId) : loginRevisionTask(tasks);
            if (!target) throw new HttpError(409, '当前计划没有可保存验收调整的开发任务。');
            const planVersion = (run.planVersion ?? 1) + 1;
            const detail = failure.failureHelp.detail;
            const setup = stateDependency ? `验收清单修订 v${planVersion}。补齐重启前已批准的状态写入依赖，保留请求、断言和任务图。${detail}`
              : dynamicDom ? `验收清单修订 v${planVersion}。使用实际浏览器结果核对动态页面，保留任务图。${detail}`
                : loginRevisionNote(planVersion, detail);
            if (target.description.length + setup.length + 2 > 5000) throw new HttpError(409, '这项开发任务的说明已达上限。请在开发任务中整理说明后重试。');
            target.description += `\n\n${setup}`;
            const updated = await atPlanRevisionCheckpoint(projectId, () => orchestrator.action(projectId, runId, {
              action: 'revise_plan', revision: run.planRevision, tasks, feedback: setup,
            }, { assertAccess: () => { requestChecks.get(request)?.(); } }));
            return respond(response, 200, { run: updated });
          }
          if (segments.length === 8 && segments[7] === 'repair' && method === 'POST') {
            const input = await readJson(request);
            const names = ['contractRevision', ...['repairNote', 'renewedDefinition'].filter(key => Object.hasOwn(input, key))];
            const body = Object.hasOwn(input, 'renewedDefinition') ? dataFields(input, names) : exactFields(input, names);
            return respond(response, 202, await plannedExecutionService.repair({ ...identity, executionId: segments[6], ...body }, { subject: teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject() }));
          }
          if (segments.length === 8 && segments[7] === 'download' && method === 'GET') {
            const file = await downloadPlannedSource({ ...identity, executionId: segments[6] });
            return respond(response, 200, file.buffer, file.contentType, { 'Content-Disposition': `attachment; filename="${file.filename}"` });
          }
          if (segments.length === 8 && segments[7] === 'delivery-manifest' && method === 'GET') {
            const file = await downloadPlannedSource({ ...identity, executionId: segments[6] });
            return respond(response, 200, { filename: file.filename, manifest: inspectDeliveryManifest(file.buffer, file.filename) });
          }
          throw new HttpError(['GET', 'POST'].includes(method) ? 404 : 405, '未找到该研发执行接口或方法不支持。');
        }
        if (segments[5] === 'verification-plans') {
          requireLocalExecutionRequest(request, server);
          if (!verificationPlanningService) throw new HttpError(404, '当前服务尚未开放独立测试提案。');
          const identity = { projectId, runId };
          const currentDefinition = result => result.proposals?.findLast(item => item.current && ['draft', 'approved', 'rejected'].includes(item.status));
          if (segments.length === 6 && method === 'GET') {
            const result = await verificationPlanningService.list(identity);
            if (!result.capabilities) return respond(response, 200, result);
            const canRecoverLogin = Boolean(plannedExecutionService && result.capabilities.canImportDefinition && !currentDefinition(result)
              && (!teamAccess || teamAccess.identity(request.headers.cookie)?.role === 'owner') && previousLoginPlan(run));
            requestChecks.get(request)?.();
            return respond(response, 200, { ...result, capabilities: { ...result.capabilities, canRecoverLogin } });
          }
          if (segments.length === 7 && segments[6] === 'recover-login' && method === 'POST') {
            const { contractRevision, planRevision } = exactFields(await readJson(request), ['contractRevision', 'planRevision']);
            const fallback = { proposal: null, reason: '未能从旧清单确认所需的登录步骤。请检查或导入当前计划的验收清单。' };
            const recovery = await orchestrator.withProjectCheckpoint(projectId, async () => {
              const { run: current } = store.getRun(projectId, runId);
              const result = await verificationPlanningService.list(identity);
              requestChecks.get(request)?.();
              if (current.planRevision !== planRevision || result.capabilities?.contractRevision !== contractRevision) {
                throw new HttpError(409, '计划或验收规则已变化，请刷新工作区。');
              }
              const previous = previousLoginPlan(current);
              if (!plannedExecutionService || !previous) return { status: 200, body: fallback };
              const existing = currentDefinition(result);
              if (existing) return { status: 200, body: { proposal: existing } };
              if (!result.capabilities.canImportDefinition) throw new HttpError(409, result.capabilities.manualReason);
              const { executions } = await plannedExecutionService.list(identity);
              const draft = loginContinuationDraft({ run: current, previous, proposals: result.proposals, executions });
              if (!draft) return { status: 200, body: fallback };
              requestChecks.get(request)?.();
              try {
                const imported = await verificationPlanningService.importDefinition({ ...identity, contractRevision, ...draft });
                return { status: 201, body: imported };
              } catch (error) {
                if (error.code === 'invalid_proposal') return { status: 200, body: fallback };
                throw error;
              }
            });
            return respond(response, recovery.status, recovery.body);
          }
          if (segments.length === 7 && segments[6] === 'propose' && method === 'POST') {
            const body = exactFields(await readJson(request), ['contractRevision']);
            requestChecks.get(request)?.();
            return respond(response, 202, await verificationPlanningService.propose({ ...identity, ...body }));
          }
          if (segments.length === 7 && segments[6] === 'import' && method === 'POST') {
            const body = dataFields(await readJson(request), ['contractRevision', 'proposal', 'feedback']);
            const imported = await orchestrator.withProjectCheckpoint(projectId, () => {
              requestChecks.get(request)?.();
              return verificationPlanningService.importDefinition({ ...identity, ...body });
            });
            return respond(response, 201, imported);
          }
          if (segments.length === 8 && segments[7] === 'renew-policy' && method === 'POST') {
            const body = dataFields(await readJson(request), ['revision', 'contractRevision', 'executionId', 'feedback']);
            if (typeof verificationPlanningService.renewPolicy !== 'function' || typeof plannedExecutionService?.policyRenewalSource !== 'function'
              || typeof executionService?.withProjectCheckpoint !== 'function' || typeof plannedExecutionService.withProjectCheckpoint !== 'function') {
              throw new HttpError(409, '当前服务没有可核对的验收规则续认入口。');
            }
            const { executionId, ...renewal } = body, proposalId = segments[6];
            const result = await orchestrator.withProjectCheckpoint(projectId, () => executionService.withProjectCheckpoint(projectId,
              () => plannedExecutionService.withProjectCheckpoint(projectId, () => {
                requestChecks.get(request)?.();
                const source = plannedExecutionService.policyRenewalSource({ ...identity, executionId, proposalId, revision: renewal.revision });
                return verificationPlanningService.renewPolicy({ ...identity, proposalId, ...renewal, ...source });
              })));
            requestChecks.get(request)?.();
            return respond(response, result.created ? 201 : 200, { proposal: result.proposal });
          }
          if (segments.length === 8 && segments[7] === 'repair-draft') {
            const source = { ...identity, proposalId: segments[6] }, checkAccess = () => requestChecks.get(request)?.();
            if (method === 'GET') {
              const editable = url.searchParams.get('edit') === '1';
              if (editable && teamAccess) teamAccess.requireRole(request.headers.cookie, ['owner']);
              const result = await verificationRecovery.read(source, { editable });
              checkAccess();
              return respond(response, 200, result);
            }
            if (method === 'POST') {
              const input = await readJson(request);
              const body = dataFields(input, Object.hasOwn(input, 'proposal') ? ['contractRevision', 'proposal', 'feedback'] : ['contractRevision']);
              const result = await orchestrator.withProjectCheckpoint(projectId, () => verificationRecovery.save(source, body,
                { checkAccess, importDefinition: value => verificationPlanningService.importDefinition(value), list: value => verificationPlanningService.list(value) }));
              return respond(response, 201, result);
            }
          }
          if (segments.length === 8 && ['revise', 'approve', 'reject', 'cancel'].includes(segments[7]) && method === 'POST') {
            const action = segments[7], allowed = action === 'cancel' ? [] : action === 'revise' ? ['revision', 'proposal', 'feedback'] : ['revision', 'feedback'];
            const body = dataFields(await readJson(request), allowed);
            if (action === 'approve') {
              const { proposals } = await verificationPlanningService.list(identity);
              const draft = proposals.find(row => row.id === segments[6] && row.revision === body.revision && row.current && row.status === 'draft');
              if (repeatedCounterSteps(draft?.proposal).length) {
                const { diagnostic } = await verificationRecovery.read({ ...identity, proposalId: draft.id });
                if (diagnostic.suggestedRepair) throw new HttpError(409, '清单中列表条目和总数用了同一个检查位置。请先修复清单，再确认。');
              }
              requestChecks.get(request)?.();
            }
            return respond(response, 200, await verificationPlanningService[action]({ ...identity, proposalId: segments[6], ...body }));
          }
          throw new HttpError(['GET', 'POST'].includes(method) ? 404 : 405, '未找到该测试提案接口或请求方法不受支持。');
        }
        if (segments[5] === 'executions') {
          requireLocalExecutionRequest(request, server);
          if (!executionService) throw new HttpError(404, '当前服务尚未开放网页代码执行。');
          const identity = { projectId, runId };
          if (segments.length === 6) {
            if (method !== 'GET') throw new HttpError(405, '执行记录仅支持读取。');
            return respond(response, 200, await executionService.list(identity));
          }
          if (segments.length === 7 && segments[6] === 'start') {
            if (method !== 'POST') throw new HttpError(405, '启动执行请使用POST请求。');
            const body = exactFields(await readJson(request), ['profileId', 'contractRevision']);
            return respond(response, 202, await fixedAdmission(projectId, () => executionService.start({ ...identity, ...body })));
          }
          if (segments.length === 8 && segments[7] === 'action') {
            if (method !== 'POST') throw new HttpError(405, '执行动作请使用POST请求。');
            const input = await readJson(request);
            const body = exactFields(input, ['retry', 'recheck', 'repair'].includes(input?.action) ? ['action', 'profileId', 'contractRevision'] : ['action']);
            if (!['cancel', 'retry', 'recheck', 'repair', 'preview', 'stop_preview'].includes(body.action)) throw new HttpError(400, '执行动作无效，请刷新后使用页面提供的操作。');
            const action = () => executionService.action({ ...identity, executionId: segments[6], ...body });
            return respond(response, 200, await (['retry', 'recheck', 'repair', 'preview'].includes(body.action) ? fixedAdmission(projectId, action) : action()));
          }
          if (segments.length === 8 && segments[7] === 'download') {
            if (method !== 'GET') throw new HttpError(405, '源码下载仅支持读取。');
            const file = await executionService.download({ ...identity, executionId: segments[6] });
            return respond(response, 200, file.buffer, file.contentType, {
              'Content-Disposition': `attachment; filename="verified-source.zip"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
            });
          }
          throw new HttpError(404, '未找到该执行接口。');
        }
        if (segments.length === 6 && segments[5] === 'action' && method === 'POST') {
          const input = await readJson(request);
          if (automaticDelivery.ownsProject(projectId)) {
            const clarification = automaticDelivery.ownsRun(projectId, runId) && run.automaticDelivery?.status === 'needs_clarification';
            const actions = orchestrator.planningIssue(project, run)?.kind === 'specification_meeting'
              ? ['answer_planning_issue'] : ['answer_planning_issue', 'clarify_spec', 'revise_spec', 'supplement_spec'];
            if (!clarification || !actions.includes(input.action)) {
              throw new HttpError(409, '当前项目由自动流程推进。有待澄清的业务问题时，可提交答复。');
            }
            automaticDelivery.assertDispatch(run);
          }
          const apply = () => orchestrator.action(projectId, runId, input, { assertAccess: () => { requestChecks.get(request)?.(); } });
          let updated;
          if (input.action === 'revise_plan' && run.status === 'succeeded') {
            updated = await atPlanRevisionCheckpoint(projectId, apply);
          } else updated = await apply();
          const issueAction = ['explain_planning_issue', 'answer_planning_issue', 'start_spec_meeting', 'advance_spec_meeting', 'repair_spec_meeting'].includes(input.action);
          return respond(response, 200, { run: issueAction ? await orchestrator.describeRun(project, updated) : updated });
        }
        if (segments.length === 7 && segments[5] === 'artifacts' && method === 'GET') {
          const artifact = run.artifacts.find(item => item.name === segments[6]);
          if (!artifact) throw new HttpError(404, '产物尚未生成或不存在。');
          const headers = url.searchParams.get('download') === '1' ? { 'Content-Disposition': `attachment; filename="${artifact.name}"` } : {};
          return respond(response, 200, artifact.content, artifact.name.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8', headers);
        }
        if (segments.length === 6 && segments[5] === 'download' && method === 'GET') {
          if (run.status !== 'succeeded') throw new HttpError(409, '请先完成审阅并确认导出。');
          const files = [{ name: 'requirements.md', content: (run.sourceSnapshot ?? project.source).content }, ...run.artifacts.map(({ name, content }) => ({ name, content }))];
          return respond(response, 200, createZip(files), 'application/zip', { 'Content-Disposition': `attachment; filename="project-documents.zip"; filename*=UTF-8''${encodeURIComponent(project.name)}.zip` });
        }
        throw new HttpError(404, '未找到该接口。');
      }
      if (!['GET', 'HEAD'].includes(method)) throw new HttpError(405, '静态文件仅支持读取。');
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, '网址编码无效。'); }
      if (pathname.includes('\0')) throw new HttpError(400, '文件路径无效。');
      const file = path.resolve(publicDir, `.${pathname === '/' ? '/index.html' : pathname}`);
      const relative = path.relative(publicDir, file);
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new HttpError(403, '不可访问此文件。');
      let info;
      try { info = await stat(file); } catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new HttpError(404, '未找到该页面。'); throw error; }
      if (!info.isFile()) throw new HttpError(404, '未找到该页面。');
      const body = await readFile(file);
      if (method === 'HEAD') { response.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', 'Content-Length': body.length }); return response.end(); }
      respond(response, 200, body, MIME[path.extname(file)] ?? 'application/octet-stream');
    } catch (error) {
      if (response.headersSent) { response.end(); return; }
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status >= 500) console.error('[server]', error.message);
      respond(response, status, { error: status >= 500 ? '服务处理失败，请查看服务端终端后重试。' : error.message });
    }
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  const close = () => {
    if (!closing) closing = (async () => {
      await Promise.all([automaticDelivery.shutdown(), candidateDelivery.shutdown(), agenticDelivery.shutdown()]);
      const lifecycle = await Promise.allSettled([evolutionService?.shutdown(), localReleasesService?.shutdown(), plannedDatasetService?.close(), factoryWorkbench.close()]);
      const results = [...lifecycle, ...await Promise.allSettled([simulationService.shutdown(), orchestrator.shutdown(), executionService?.shutdown(), sourceChangeService?.shutdown(), verificationPlanningService?.shutdown(), plannedExecutionService?.shutdown()])];
      if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      teamAccess?.close();
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    })();
    return closing;
  };
  return { server, store, orchestrator, simulationService, executionService, sourceChangeService, verificationPlanningService, plannedExecutionService, localReleasesService, plannedDatasetService, evolutionService, teamAccess, agentSettings, close };
}

export async function startServer(options = {}) {
  if (options.loadEnv !== false) await loadEnv();
  const app = await createApp(options);
  const port = options.port ?? Number(process.env.PORT || 4317);
  const host = options.host ?? process.env.HOST ?? '127.0.0.1';
  try { await new Promise((resolve, reject) => { app.server.once('error', reject); app.server.listen(port, host, resolve); }); }
  catch (cause) { try { await app.close(); } catch { cause.executionCleanupFailed = true; } throw cause; }
  const address = app.server.address();
  return { ...app, url: `http://${host}:${address.port}` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const agenticDeliveryDefault = process.env.TASKFLOW_AGENTIC_DELIVERY !== '0';
  startServer({ agenticDeliveryDefault }).then(app => {
    const engineHint = agenticDeliveryDefault ? 'Agentic 工具循环引擎（默认）' : '旧版自动交付流程（TASKFLOW_AGENTIC_DELIVERY=0）';
    console.log(`\n  需求编排工作台  ${app.url}\n  自动交付默认引擎：${engineHint}\n  本地数据保存在 data/；按 Ctrl+C 停止。\n`);
    let stopping = false;
    const stop = async () => { if (stopping) return; stopping = true; await app.close(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }).catch(error => { console.error(`启动失败：${error.code === 'EADDRINUSE' ? '端口已被占用，请调整 .env 中的 PORT。' : error.message}`); process.exitCode = 1; });
}

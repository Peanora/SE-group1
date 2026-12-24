import { bootstrapUnity } from '../runtime/unity-bootstrap.mjs';
import { PLATFORM_MEMORY_PROJECT_ID } from '../agentic/memory/self-improving-loop.mjs';
import { bootstrapUnreal } from '../runtime/unreal-adapter.mjs';
import { HttpError } from '../core/documents.mjs';
import { normalizeStagePolicy } from '../core/stage-policy.mjs';
import { compactRunForWire, projectSingleNodeTraceForWire } from '../core/run-projection.mjs';
import { createLocalExecutionSubject } from '../core/team-access.mjs';
import { inspectLocalGitRepo } from '../runtime/git-worktree.mjs';
import { onboardProject } from '../runtime/project-onboarder.mjs';
import { dataFields, readJson, requireLocalExecutionRequest, respond } from './http-utils.mjs';

function compactStatus(run, status) {
  const fields = ['enabled', 'engine', 'workflowTemplate', 'runId', 'status', 'phase', 'stage', 'message',
    'mayStop', 'canRequestStop', 'canRetryArchiveVerification', 'downloadReady', 'downloadAvailable',
    'previewAvailable', 'preview', 'manifestAvailable', 'canIterate', 'taskCount', 'requirePrdApproval'];
  return { ...Object.fromEntries(fields.map(key => [key, status[key]])), updatedAt: run.updatedAt };
}

function artifactContentType(name) {
  if (name.endsWith('.json')) return 'application/json; charset=utf-8';
  if (name.endsWith('.mjs') || name.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (name.endsWith('.txt') || name.endsWith('.log')) return 'text/plain; charset=utf-8';
  return 'text/markdown; charset=utf-8';
}

async function inspectRepository({ request, response, server, commandTrustStore, store }) {
  requireLocalExecutionRequest(request, server);
  const body = await readJson(request);
  const created = body.autoInit === true && !body.dryRun && body.expectedCommit == null && (
    await bootstrapUnity(body.repoPath,body.bootstrapRequest,store.directory)
    || await bootstrapUnreal(body.repoPath, body.bootstrapRequest)
  );
  const repo = await inspectLocalGitRepo({
    repoPath: body.repoPath,
    expectedCommit: body.expectedCommit,
    autoInit: Boolean(body.autoInit),
  });
  if (created) repo.initialized = true;
  const onboarding = repo?.repoPath
    ? await onboardProject(repo.repoPath, { dryRun: Boolean(body.dryRun) }).catch(() => null)
    : null;
  const commands = onboarding?.manifest?.commands || null;
  const commandTrust = repo?.repoPath && commandTrustStore && commands
    ? commandTrustStore.isApproved({ repoPath: repo.repoPath, commands })
    : null;
  respond(response, 200, { repo, onboarding, commandTrust });
  return true;
}

async function approveRepositoryCommands({ request, response, server, teamAccess, commandTrustStore }) {
  requireLocalExecutionRequest(request, server);
  if (!commandTrustStore) throw new HttpError(503, '清单命令授权存储未初始化。');
  const body = await readJson(request);
  const repo = await inspectLocalGitRepo({ repoPath: body.repoPath });
  const onboarding = await onboardProject(repo.repoPath, { dryRun: false });
  const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
  const approvedBy = subject?.displayName || subject?.name || subject?.id || 'local-owner';
  const approval = commandTrustStore.approve({
    repoPath: repo.repoPath,
    commands: onboarding.manifest.commands,
    fingerprint: body.fingerprint || null,
    approvedBy,
  });
  respond(response, 200, { approved: true, approval, onboarding });
  return true;
}

function retireProjectMemory({ request, response, server, store, memoryStore, projectId, segments }) {
  requireLocalExecutionRequest(request, server);
  store.get(projectId);
  const entryId = decodeURIComponent(segments[4] || '').trim();
  if (!entryId) throw new HttpError(400, '缺少经验条目 ID。');
  if (!memoryStore || typeof memoryStore.retireMemory !== 'function') {
    throw new HttpError(404, '当前环境未启用经验库。');
  }
  const owned = [
    ...memoryStore.recall({ projectId, limit: 100 }),
    ...(projectId === PLATFORM_MEMORY_PROJECT_ID ? [] : memoryStore.recall({ projectId: PLATFORM_MEMORY_PROJECT_ID, limit: 100 })),
  ].some(item => item.id === entryId);
  if (!owned) throw new HttpError(404, '未找到可淘汰的经验条目。');
  memoryStore.retireMemory(entryId);
  respond(response, 200, { retired: true, id: entryId });
  return true;
}

function readProjectMemory({ response, store, memoryStore, projectId }) {
  store.get(projectId);
  if (!memoryStore) {
    respond(response, 200, { entries: [], platformEntries: [], sessions: [] });
    return true;
  }
  const entries = memoryStore.recall({ projectId, limit: 40 });
  const platformEntries = projectId === PLATFORM_MEMORY_PROJECT_ID
    ? []
    : memoryStore.recall({ projectId: PLATFORM_MEMORY_PROJECT_ID, limit: 30 });
  const sessions = typeof memoryStore.listRoleSessions === 'function' ? memoryStore.listRoleSessions(projectId) : [];
  respond(response, 200, { entries, platformEntries, sessions });
  return true;
}

async function auditEvents({ response, store, segments, url }) {
  store.get(segments[2]);
  const runId = url.searchParams.get('runId') || null;
  const eventType = url.searchParams.get('eventType') || null;
  const sinceSeq = Number(url.searchParams.get('sinceSeq') || 0);
  const limit = Number(url.searchParams.get('limit') || 200);
  const events = typeof store.queryAuditEvents === 'function'
    ? store.queryAuditEvents({ projectId: segments[2], runId, eventType, sinceSeq, limit })
    : [];
  const storage = typeof store.getStorageStats === 'function' ? store.getStorageStats() : null;
  respond(response, 200, { events, storage });
  return true;
}

async function lockVersion({ request, response, workflowEngine, teamAccess, server, segments }) {
  if (!workflowEngine) throw new HttpError(503, '工作流编排引擎未初始化。');
  requireLocalExecutionRequest(request, server);
  const body = await readJson(request);
  const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
  const lockedBy = subject?.displayName || subject?.name || subject?.id || 'local-owner';
  respond(response, 201, workflowEngine.lockWorkflowVersion(segments[2], { label: body.label, lockedBy }));
  return true;
}

async function applyDraft({ request, response, method, server, workflowEngine, segments }) {
  if (!workflowEngine) throw new HttpError(503, '工作流编排引擎未初始化。');
  const projectId = segments[2];
  if (method === 'GET') {
    respond(response, 200, workflowEngine.getWorkflowDraftState(projectId));
    return true;
  }
  if (method === 'PUT') {
    requireLocalExecutionRequest(request, server);
    const body = await readJson(request);
    respond(response, 200, workflowEngine.saveWorkflowDraftState(projectId, body));
    return true;
  }
}

function resolveVersion(input, store, projectId) {
  let effectiveMode = input.executionMode || input.automaticDelivery?.executionMode || input.automatic?.executionMode || null;
  let lockedVersion = null;
  if (input.workflowVersionId && typeof store.getWorkflowVersion === 'function') {
    lockedVersion = store.getWorkflowVersion(projectId, input.workflowVersionId);
    const lockedMode = lockedVersion.graph?.executionMode || 'greenfield';
    if (effectiveMode && effectiveMode !== lockedMode) throw new HttpError(409, '执行方式与锁定版本不一致，请重新选择版本。');
    effectiveMode = lockedMode;
  }
  return { effectiveMode, lockedVersion };
}

function requireLaunchConsent(input) {
  if (input.automaticDelivery?.modelUsageConfirmed !== true) {
    throw new HttpError(400, '启动已有仓库工作流需要明确确认模型调用授权（modelUsageConfirmed: true）。');
  }
}

function bindSelection(input, models, consent) {
  if (input?.modelSelection === undefined) return;
  if (!models) throw new HttpError(403, '仅本机桌面端可指定本次运行的模型。');
  if (consent !== true) throw new HttpError(400, '切换运行模型前请确认本次模型用量。');
  input.modelSelection = models.select(input.modelSelection);
}

function applyLockedWorkflow(input, lockedVersion) {
  const launchInput = { ...input };
  if (lockedVersion?.graph?.nodes) {
    const meetingNode = lockedVersion.graph.nodes.find(n => n.id === 'meeting');
    launchInput.automaticDelivery = {
      ...launchInput.automaticDelivery, workflowTemplate: 'standard',
      requirePrdApproval: Boolean(meetingNode?.enabled !== false && meetingNode?.requireHumanApproval),
    };
    launchInput.workflowGraph = lockedVersion.graph;
    launchInput.workflowVersionId = lockedVersion.id;
    launchInput.workflowVersionTag = lockedVersion.versionTag;
  }
  return launchInput;
}

function requestStagePolicy(input, effectiveMode, lockedVersion) {
  const stagePolicy = normalizeStagePolicy(input.automaticDelivery?.stagePolicy);
  if (stagePolicy && (effectiveMode === 'brownfield' || lockedVersion || input.workflowGraph || input.automaticDelivery.workflowTemplate !== 'standard'))
    throw new HttpError(422, '分阶段研发需要新建标准 Web 项目。');
  return stagePolicy;
}

function buildBrownfieldLaunchInput(input, claim) {
  const ad = input.automaticDelivery || {};
  const auto = input.automatic || {};
  return {
    claimDevelopment: claim,
    interactiveSupervisorHold: input.interactiveSupervisorHold===true || ad.interactiveSupervisorHold===true || input.interactiveHold===true,
    workflowVersionId: input.workflowVersionId,
    workflowPreset: input.workflowPreset ?? ad.workflowPreset,
    enableSpec: input.enableSpec ?? ad.enableSpec,
    enableE2e: input.enableE2e ?? ad.enableE2e,
    enableReview: input.enableReview ?? ad.enableReview,
    enableAutoRework: input.enableAutoRework ?? ad.enableAutoRework,
    maxAutoReworkRounds: input.maxAutoReworkRounds ?? ad.maxAutoReworkRounds,
    modelSelection: input.modelSelection,
    workflowTemplate: ad.workflowTemplate,
    requirePrdApproval: ad.requirePrdApproval,
    targetRepoPath: input.targetRepoPath ?? auto.targetRepoPath,
    sourceCommit: input.sourceCommit ?? auto.sourceCommit,
    awaitCompletion: Boolean(input.awaitCompletion),
  };
}

async function startRun({ request, response, server, teamAccess, workflowEngine, agenticDelivery, store, projectId, desktopModels }) {
  requireLocalExecutionRequest(request, server);
  const input = await readJson(request);
  const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
  const modelSelection = input.modelSelection;
  bindSelection(input, desktopModels, input.automaticDelivery?.modelUsageConfirmed);
  const { effectiveMode, lockedVersion } = resolveVersion(input, store, projectId);
  const stagePolicy = requestStagePolicy(input, effectiveMode, lockedVersion);
  // Only a trusted desktop controller can bind a turn. Never persist a link
  // copied from request JSON. Claim after any asynchronous repository probe.
  delete input.assistantLink;
  const claim = (repository) => {
    if (input.assistantTicket === undefined) return undefined;
    requireLaunchConsent(input);
    if (!desktopModels?.claimDevelopment) throw new HttpError(403, '请在原桌面会话确认开发方案。');
    if (input.workflowGraph && !lockedVersion) throw new HttpError(409, '开发方案只能使用已锁定的自定义流程。');
    return desktopModels.claimDevelopment(projectId, input.assistantTicket, {
      revision: input.expectedSourceRevision,
      generation: input.expectedSourceGeneration,
      mode: effectiveMode || 'greenfield',
      versionId: lockedVersion?.id,
      template: lockedVersion ? 'standard' : input.automaticDelivery.workflowTemplate,
      modelSelection,
      requirePrdApproval: input.automaticDelivery.requirePrdApproval,
      stagePolicy,
      continueIndependent: input.automaticDelivery.continueIndependent === true,
      independentIds: input.automaticDelivery.independentIds,
      targetRepoPath: repository?.targetRepoPath,
      sourceCommit: repository?.sourceCommit,
    });
  };
  if (effectiveMode === 'brownfield' && workflowEngine) {
    requireLaunchConsent(input);
    const run = await workflowEngine.startBrownfieldRun(projectId, buildBrownfieldLaunchInput(input, claim));
    respond(response, 201, { run });
    return true;
  }
  const launchInput = applyLockedWorkflow(input, lockedVersion);
  launchInput.assistantLink = claim();
  const run = await agenticDelivery.start(projectId, launchInput, subject);
  respond(response, 201, { run });
  return true;
}

async function controlRun({ request, response, server, workflowEngine, teamAccess, projectId, runId, segments, desktopModels, agenticDelivery }) {
  if (!workflowEngine) throw new HttpError(503, '工作流控制服务未初始化。');
  requireLocalExecutionRequest(request, server);
  const body = await readJson(request);
  const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
  if (segments[6] === 'stage-command') {
    respond(response, 202, await agenticDelivery.stageCommand(projectId, runId, body));
    return true;
  }
  if (segments[6] === 'pause') {
    respond(response, 200, { run: await workflowEngine.pauseRun(projectId, runId) });
    return true;
  }
  if (segments[6] === 'resume') {
    respond(response, 200, { run: await workflowEngine.resumeRun(projectId, runId, { awaitCompletion: Boolean(body.awaitCompletion) }) });
    return true;
  }
  if (segments[6] === 'human-decision') {
    respond(response, 200, { run: await workflowEngine.humanDecision(projectId, runId, body, subject) });
    return true;
  }
  if (segments[6] === 'retry-node') {
    bindSelection(body, desktopModels, body.modelUsageConfirmed);
    respond(response, 200, { run: await workflowEngine.retryNode(projectId, runId, body) });
    return true;
  }
  if (segments[6] === 'rollback') {
    respond(response, 200, await workflowEngine.rollbackCheckpoint(projectId, runId, body));
    return true;
  }
  if (segments[6] === 'merge-branch') {
    respond(response, 200, await workflowEngine.mergeBranch(projectId, runId, body));
    return true;
  }
  return false;
}

async function readArtifact({ run, store, response, url, segments }) {
  const artifact = (run.artifacts || []).find(item => item.name === segments[6]);
  if (!artifact) throw new HttpError(404, '产物尚未生成或不存在。');
  const content = typeof artifact.content === 'string'
    ? artifact.content
    : (typeof store?.readArtifactContent === 'function' ? await store.readArtifactContent(artifact) : null);
  if (content === null) throw new HttpError(404, '产物正文缺失，无法读取。');
  const headers = url.searchParams.get('download') === '1'
    ? { 'Content-Disposition': `attachment; filename="${artifact.name}"` }
    : {};
  respond(response, 200, content, artifactContentType(artifact.name), headers);
  return true;
}

async function approvePrd({ request, response, server, teamAccess, agenticDelivery, projectId, runId }) {
  requireLocalExecutionRequest(request, server);
  const body = await readJson(request);
  const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
  respond(response, 200, await agenticDelivery.approvePrd(projectId, runId, body, subject));
  return true;
}

import {historicalUsageView} from '../agentic/usage-history.mjs';

async function readSingleRun({ response, run, url, store }) {
  run=await historicalUsageView(run,store);
  const compactArtifacts = url.searchParams.get('compactArtifacts') === '1';
  const compactTraces = url.searchParams.get('compactTraces') === '1';
  const payloadRun = compactArtifacts || compactTraces
    ? await compactRunForWire(run, store?.blobs ?? null, { compactTraces })
    : (typeof store?.hydrateRun === 'function' ? await store.hydrateRun(run) : run);
  respond(response, 200, { run: payloadRun });
  return true;
}

function readSingleNodeTrace({ response, run, segments }) {
  const nodeId = segments[6];
  const raw = run?.nodeTraces?.[nodeId] ?? run?.automaticDelivery?.nodeTraces?.[nodeId] ?? null;
  if (!raw) throw new HttpError(404, `未找到节点 ${nodeId} 的执行追踪记录。`);
  respond(response, 200, { nodeId, trace: projectSingleNodeTraceForWire(raw) });
  return true;
}

function readRunFacts({ response, url, store, projectId, runId }) {
  const kind = url.searchParams.get('kind') || null;
  const factId = url.searchParams.get('factId') || null;
  const limit = Number(url.searchParams.get('limit') || 200);
  const facts = typeof store?.queryRunFacts === 'function'
    ? store.queryRunFacts({ projectId, runId, kind, factId, limit })
    : [];
  respond(response, 200, { facts, total: facts.length });
  return true;
}

function readRunSubresource({ request, response, url, segments, sseBroker, store, projectId, runId }) {
  const section = segments[5];
  if (section === 'events') {
    if (!sseBroker) throw new HttpError(503, 'SSE 事件服务未初始化。');
    sseBroker.subscribe({ request, response, projectId, runId, sinceSeq: url.searchParams.get('sinceSeq') });
    return true;
  }
  if (section === 'checkpoints') {
    const checkpoints = typeof store.listCheckpoints === 'function' ? store.listCheckpoints(runId) : [];
    respond(response, 200, { checkpoints });
    return true;
  }
  if (section === 'facts') return readRunFacts({ response, url, store, projectId, runId });
  return false;
}

async function readRunData(ctx) {
  const { request, response, server, run, segments, agenticDelivery } = ctx;
  if (segments.length === 5) return readSingleRun(ctx);
  if (segments.length === 6) return readRunSubresource(ctx);
  if (segments.length === 7 && segments[5] === 'artifacts') return readArtifact(ctx);
  if (segments.length === 7 && segments[5] === 'nodes') return readSingleNodeTrace(ctx);
  if (segments.length === 7 && segments[5] === 'stage-evidence') {
    requireLocalExecutionRequest(request, server);
    ctx.teamAccess?.executionSubject(request.headers.cookie);
    const evidence = await agenticDelivery.stageEvidence(ctx.projectId, ctx.runId, segments[6]);
    respond(response, 200, evidence, 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
    return true;
  }
  if (segments.length === 8 && segments[5] === 'prompts') {
    requireLocalExecutionRequest(request, server);
    const prompt = await agenticDelivery.prompt(run, segments[6], segments[7]);
    respond(response, 200, { prompt }, 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
    return true;
  }
  return false;
}

async function readDelivery({ request, response, url, segments, teamAccess, agenticDelivery, workflowEngine, run, project }) {
  if (segments.length === 6) {
    const mayStop = !teamAccess || teamAccess.identity(request.headers.cookie)?.role === 'owner';
    const status = await agenticDelivery.status(project, run, { mayStop });
    if (run.executionMode === 'brownfield') {
      status.mayStop = status.canRequestStop = Boolean(mayStop && run.status === 'running' && workflowEngine?.canStopRun(run.id));
    }
    respond(response, 200, url.searchParams.get('compact') === '1' ? compactStatus(run, status) : status);
    return true;
  }
  if (segments.length !== 7) return false;
  if (segments[6] === 'download') {
    const file = await agenticDelivery.download(project, run);
    respond(response, 200, file.bytes, 'application/zip', {
      'Content-Disposition': `attachment; filename="delivery.zip"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
    });
    return true;
  }
  if (segments[6] === 'manifest') {
    respond(response, 200, { manifest: await agenticDelivery.manifest(project, run) });
    return true;
  }
  if (segments[6] === 'file') {
    respond(response, 200, await agenticDelivery.readArchiveFile(project, run, url.searchParams.get('path') || ''));
    return true;
  }
  return false;
}

async function changeDelivery(ctx) {
  const { request, response, segments, teamAccess, agenticDelivery, projectId, runId, run, project } = ctx;
  if (segments.length !== 7) return false;
  if (segments[6] === 'approve-prd') return approvePrd(ctx);
  if (segments[6] === 'stop') {
    dataFields(await readJson(request), []);
    const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
    if (run.executionMode === 'brownfield') {
      const stopped = await ctx.workflowEngine.stopRun(projectId, runId);
      respond(response, 202, await agenticDelivery.status(project, stopped, { mayStop: false }));
    } else {
      respond(response, 202, await agenticDelivery.stop(projectId, runId, subject));
    }
    return true;
  }
  if (segments[6] === 'verify-archive') {
    respond(response, 200, await agenticDelivery.verifyArchive(project, run));
    return true;
  }
  if (segments[6] === 'preview') {
    const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
    respond(response, 200, { preview: await agenticDelivery.startPreview(project, run, subject) });
    return true;
  }
  if (segments[6] === 'stop-preview') {
    const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
    respond(response, 200, { preview: await agenticDelivery.stopPreview(project, run, subject) });
    return true;
  }
  if (segments[6] === 'iterate') {
    const body = await readJson(request);
    bindSelection(body, ctx.desktopModels, body.modelUsageConfirmed);
    const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
    respond(response, 201, { run: await agenticDelivery.iterate(projectId, runId, body, subject) });
    return true;
  }
  return false;
}

async function runRoute(ctx) {
  const { request, server, segments, method } = ctx;
  if (segments[5] === 'automatic-delivery') {
    requireLocalExecutionRequest(request, server);
    if (method === 'GET') return readDelivery(ctx);
    return method === 'POST' && changeDelivery(ctx);
  }
  if (method === 'GET') return readRunData(ctx);
  if (method !== 'POST' || segments.length !== 7) return false;
  if (segments[5] === 'control') return controlRun(ctx);
  if (segments[5] === 'automatic' && segments[6] === 'approve-prd') return approvePrd(ctx);
  return false;
}

function handleProjectMemoryRoute(ctx) {
  const { segments, method } = ctx;
  if (segments.length === 4 && method === 'GET') return readProjectMemory(ctx);
  if (segments.length === 6 && segments[5] === 'retire' && method === 'POST') return retireProjectMemory(ctx);
  return false;
}

function projectRoute(ctx) {
  const { segments, method } = ctx;
  if (segments.length === 4 && segments[3] === 'workflow-draft') return applyDraft(ctx);
  if (segments.length === 4 && segments[3] === 'audit-events' && method === 'GET') return auditEvents(ctx);
  if (segments[3] === 'memory') return handleProjectMemoryRoute(ctx);
  if (segments.length === 5 && segments[3] === 'workflow-versions' && segments[4] === 'lock' && method === 'POST') return lockVersion(ctx);
  return false;
}

export function createAgenticRouter(services) {
  return {
    async handle(input) {
      const { segments, method } = input;
      const projectId = segments[2];
      const ctx = { ...services, ...input, projectId };
      if (segments.length === 3 && segments[1] === 'git-repos' && segments[2] === 'inspect' && method === 'POST') return inspectRepository(ctx);
      if (segments.length === 3 && segments[1] === 'git-repos' && segments[2] === 'approve-commands' && method === 'POST') return approveRepositoryCommands(ctx);
      if (segments[1] !== 'projects' || !projectId) return false;
      if (segments[3] !== 'runs') return projectRoute(ctx);
      if (segments.length === 4 && method === 'POST') return startRun(ctx);
      const runId = segments[4];
      const { project, run } = services.store.getRun(projectId, runId);
      if (await runRoute({ ...ctx, runId, project, run })) return true;
      throw new HttpError(404, '未找到该运行接口。');
    },
  };
}

import { HttpError } from '../core/documents.mjs';
import { createLocalExecutionSubject } from '../core/team-access.mjs';
import { inspectLocalGitRepo } from '../runtime/git-worktree.mjs';
import { dataFields, readJson, requireLocalExecutionRequest, respond } from './http-utils.mjs';
import { assessTaskComplexity, normalizeComplexityTrack } from '../agentic/complexity-router.mjs';
import { normalizeWorkflowTemplate } from '../agentic/planning.mjs';

function validateComplexityTrack(input) {
  if (Object.hasOwn(input ?? {}, 'complexityTrack') && !normalizeComplexityTrack(input.complexityTrack)) {
    throw new HttpError(400, 'complexityTrack 必须为 auto、simple 或 complex。');
  }
}

async function handleComplexityAssessment({ request, response, segments, method, store }) {
  if (method !== 'POST' || !isProjectEndpoint(segments, 'assess-complexity', 4)) return false;
  const project = store.get(segments[2]);
  const body = await readJson(request, { allowEmpty: true });
  validateComplexityTrack(body);
  const requirements = body.requirements ?? project.source?.content ?? project.source?.text ?? '';
  if (typeof requirements !== 'string') throw new HttpError(400, 'requirements 必须为文本。');
  const assessment = assessTaskComplexity(requirements, {
    iterationFeedback: body.iterationFeedback,
    requestedTrack: body.complexityTrack,
    requestedProfile: body.projectProfile,
    workflowTemplate: normalizeWorkflowTemplate(body.workflowTemplate),
    executionMode: body.executionMode,
  });
  respond(response, 200, { assessment });
  return true;
}

function artifactContentType(name) {
  if (name.endsWith('.xml')) return 'application/xml; charset=utf-8';
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.json')) return 'application/json; charset=utf-8';
  if (name.endsWith('.mjs') || name.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (name.endsWith('.txt') || name.endsWith('.log')) return 'text/plain; charset=utf-8';
  return 'text/markdown; charset=utf-8';
}

function isProjectEndpoint(segments, name, length) {
  return segments[1] === 'projects' && Boolean(segments[2]) && segments[3] === name && segments.length === length;
}

function isRunEndpoint(segments, method, name, action = null, expectedMethod = 'GET') {
  return method === expectedMethod && segments[5] === name
    && (action === null ? segments.length === 6 : segments.length === 7 && segments[6] === action);
}

function executionSubject(teamAccess, request) {
  return teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
}

async function handleProjectRead({ request, response, url, segments, method, server, store }) {
  // Inspect existing local Git repository for brownfield mode (Contract B.3)
  if (segments.length === 3 && segments[1] === 'git-repos' && segments[2] === 'inspect' && method === 'POST') {
    requireLocalExecutionRequest(request, server);
    const body = await readJson(request);
    const repo = await inspectLocalGitRepo({
      repoPath: body.repoPath,
      expectedCommit: body.expectedCommit,
    });
    respond(response, 200, { repo });
    return true;
  }

  if (isProjectEndpoint(segments, 'audit-events', 4) && method === 'GET') {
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
}

async function handleWorkflowDraft({ request, response, segments, method, server, teamAccess, workflowEngine }) {
  // Editable Workflow Draft & Version Locking (Contract B.3)
  if (isProjectEndpoint(segments, 'workflow-draft', 4)) {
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

  if (isProjectEndpoint(segments, 'workflow-versions', 5) && segments[4] === 'lock' && method === 'POST') {
    if (!workflowEngine) throw new HttpError(503, '工作流编排引擎未初始化。');
    requireLocalExecutionRequest(request, server);
    const body = await readJson(request);
    const subject = executionSubject(teamAccess, request);
    const lockedBy = subject?.displayName || subject?.name || subject?.id || 'local-owner';
    respond(response, 201, workflowEngine.lockWorkflowVersion(segments[2], { label: body.label, lockedBy }));
    return true;
  }
}

function resolveLaunchMode(input, store, projectId) {
  let effectiveMode = input.executionMode || input.automatic?.executionMode || null;
  let lockedVersion = null;
  if (input.workflowVersionId && typeof store.getWorkflowVersion === 'function') {
    lockedVersion = store.getWorkflowVersion(projectId, input.workflowVersionId);
    if (!effectiveMode) effectiveMode = lockedVersion.graph?.executionMode || 'greenfield';
  }
  return { effectiveMode, lockedVersion };
}

function applyLockedWorkflow(input, lockedVersion) {
  const launchInput = { ...input };
  if (!lockedVersion?.graph?.nodes) return launchInput;
  const meetingNode = lockedVersion.graph.nodes.find(n => n.id === 'meeting');
  const automatic = { ...(input.automatic || {}) };
  if (meetingNode?.requireHumanApproval) automatic.requirePrdApproval = true;
  return {
    ...launchInput, automatic, workflowGraph: lockedVersion.graph,
    workflowVersionId: lockedVersion.id, workflowVersionTag: lockedVersion.versionTag,
  };
}

async function handleRunLaunch({ request, response, segments, method, server, store, teamAccess, agenticDelivery, workflowEngine, projectId }) {
  if (segments.length !== 4 || method !== 'POST') return false;
  requireLocalExecutionRequest(request, server);
  const input = await readJson(request);
  validateComplexityTrack(input);
  validateComplexityTrack(input.automaticDelivery);
  const subject = executionSubject(teamAccess, request);
  const { effectiveMode, lockedVersion } = resolveLaunchMode(input, store, projectId);
  const run = effectiveMode === 'brownfield' && workflowEngine
    ? await workflowEngine.startBrownfieldRun(projectId, {
      workflowVersionId: input.workflowVersionId,
      targetRepoPath: input.targetRepoPath ?? input.automatic?.targetRepoPath,
      sourceCommit: input.sourceCommit ?? input.automatic?.sourceCommit,
      awaitCompletion: Boolean(input.awaitCompletion),
    })
    : await agenticDelivery.start(projectId, applyLockedWorkflow(input, lockedVersion), subject);
  respond(response, 201, { run });
  return true;
}

async function handleRunRead({ request, response, url, segments, method, store, sseBroker, projectId, runId, run }) {
  if (segments.length === 5 && method === 'GET') {
    respond(response, 200, { run });
    return true;
  }

  if (isRunEndpoint(segments, method, 'events')) {
    if (!sseBroker) throw new HttpError(503, 'SSE 事件服务未初始化。');
    const sinceSeq = url.searchParams.get('sinceSeq');
    sseBroker.subscribe({ request, response, projectId, runId, sinceSeq });
    return true;
  }

  if (isRunEndpoint(segments, method, 'checkpoints')) {
    const checkpoints = typeof store.listCheckpoints === 'function' ? store.listCheckpoints(runId) : [];
    respond(response, 200, { checkpoints });
    return true;
  }

  if (segments.length === 7 && segments[5] === 'artifacts' && method === 'GET') {
    const artifact = (run.artifacts || []).find(item => item.name === segments[6]);
    if (!artifact) throw new HttpError(404, '产物尚未生成或不存在。');
    const headers = url.searchParams.get('download') === '1'
      ? { 'Content-Disposition': `attachment; filename="${artifact.name}"` }
      : {};
    const content = artifact.kind === 'image' && artifact.name.endsWith('.png')
      ? Buffer.from(artifact.content, 'base64')
      : artifact.content;
    respond(response, 200, content, artifactContentType(artifact.name), headers);
    return true;
  }
}

async function handleRunControl({ request, response, segments, method, server, teamAccess, workflowEngine, projectId, runId }) {
  if (segments.length === 7 && segments[5] === 'control' && method === 'POST') {
    if (!workflowEngine) throw new HttpError(503, '工作流控制服务未初始化。');
    requireLocalExecutionRequest(request, server);
    const body = await readJson(request);
    const subject = executionSubject(teamAccess, request);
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
  }
}

async function handleDeliveryArtifacts({ request, response, url, segments, method, server, teamAccess, agenticDelivery, projectId, runId, project, run }) {
  if (isRunEndpoint(segments, method, 'automatic', 'approve-prd', 'POST')) {
    requireLocalExecutionRequest(request, server);
    const body = await readJson(request);
    const subject = executionSubject(teamAccess, request);
    respond(response, 200, await agenticDelivery.approvePrd(projectId, runId, body, subject));
    return true;
  }

  if (segments[5] === 'automatic-delivery') {
    requireLocalExecutionRequest(request, server);
    if (isRunEndpoint(segments, method, 'automatic-delivery')) {
      const mayStop = !teamAccess || teamAccess.identity(request.headers.cookie)?.role === 'owner';
      respond(response, 200, await agenticDelivery.status(project, run, { mayStop }));
      return true;
    }
    if (isRunEndpoint(segments, method, 'automatic-delivery', 'approve-prd', 'POST')) {
      const body = await readJson(request);
      const subject = executionSubject(teamAccess, request);
      respond(response, 200, await agenticDelivery.approvePrd(projectId, runId, body, subject));
      return true;
    }
    if (isRunEndpoint(segments, method, 'automatic-delivery', 'stop', 'POST')) {
      dataFields(await readJson(request), []);
      const subject = executionSubject(teamAccess, request);
      respond(response, 202, await agenticDelivery.stop(projectId, runId, subject));
      return true;
    }
    if (isRunEndpoint(segments, method, 'automatic-delivery', 'download', 'GET')) {
      const file = await agenticDelivery.download(project, run);
      respond(response, 200, file.bytes, 'application/zip', {
        'Content-Disposition': `attachment; filename="delivery.zip"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
      });
      return true;
    }
    if (isRunEndpoint(segments, method, 'automatic-delivery', 'verify-archive', 'POST')) {
      respond(response, 200, await agenticDelivery.verifyArchive(project, run));
      return true;
    }
    if (isRunEndpoint(segments, method, 'automatic-delivery', 'manifest', 'GET')) {
      respond(response, 200, { manifest: await agenticDelivery.manifest(project, run) });
      return true;
    }
    if (isRunEndpoint(segments, method, 'automatic-delivery', 'file', 'GET')) {
      respond(response, 200, await agenticDelivery.readArchiveFile(project, run, url.searchParams.get('path') || ''));
      return true;
    }
  }
}

async function handleDeliveryLifecycle({ request, response, segments, method, teamAccess, agenticDelivery, projectId, runId, project, run }) {
  if (segments[5] === 'automatic-delivery') {
    if (isRunEndpoint(segments, method, 'automatic-delivery', 'preview', 'POST')) {
      const subject = executionSubject(teamAccess, request);
      respond(response, 200, { preview: await agenticDelivery.startPreview(project, run, subject) });
      return true;
    }
    if (isRunEndpoint(segments, method, 'automatic-delivery', 'stop-preview', 'POST')) {
      const subject = executionSubject(teamAccess, request);
      respond(response, 200, { preview: await agenticDelivery.stopPreview(project, run, subject) });
      return true;
    }
    if (isRunEndpoint(segments, method, 'automatic-delivery', 'iterate', 'POST')) {
      const body = await readJson(request);
      validateComplexityTrack(body);
      const subject = executionSubject(teamAccess, request);
      respond(response, 201, { run: await agenticDelivery.iterate(projectId, runId, body, subject) });
      return true;
    }
  }
}

export function createAgenticRouter({ server, store, teamAccess, agenticDelivery, sseBroker = null, workflowEngine = null }) {
  const dependencies = { server, store, teamAccess, agenticDelivery, sseBroker, workflowEngine };
  return {
    async handle(requestContext) {
      const options = { ...dependencies, ...requestContext };
      if (await handleComplexityAssessment(options)) return true;
      if (await handleProjectRead(options) || await handleWorkflowDraft(options)) return true;
      const { segments } = requestContext;
      if (segments[1] !== 'projects' || segments[3] !== 'runs') return false;
      const projectId = segments[2];
      if (await handleRunLaunch({ ...options, projectId })) return true;
      const runId = segments[4];
      const { project, run } = store.getRun(projectId, runId);
      const runOptions = { ...options, projectId, runId, project, run };
      if (await handleRunRead(runOptions) || await handleRunControl(runOptions)) return true;
      if (await handleDeliveryArtifacts(runOptions) || await handleDeliveryLifecycle(runOptions)) return true;
      throw new HttpError(404, '未找到该运行接口。');
    },
  };
}

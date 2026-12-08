import { HttpError } from '../core/documents.mjs';
import { createLocalExecutionSubject } from '../core/team-access.mjs';
import { inspectLocalGitRepo } from '../runtime/git-worktree.mjs';
import { dataFields, readJson, requireLocalExecutionRequest, respond } from './http-utils.mjs';

function artifactContentType(name) {
  if (name.endsWith('.json')) return 'application/json; charset=utf-8';
  if (name.endsWith('.mjs') || name.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (name.endsWith('.txt') || name.endsWith('.log')) return 'text/plain; charset=utf-8';
  return 'text/markdown; charset=utf-8';
}

export function createAgenticRouter({ server, store, teamAccess, agenticDelivery, sseBroker = null, workflowEngine = null }) {
  return {
    async handle({ request, response, url, segments, method }) {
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

      if (segments[1] === 'projects' && segments[2] && segments[3] === 'audit-events' && segments.length === 4 && method === 'GET') {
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

      // Editable Workflow Draft & Version Locking (Contract B.3)
      if (segments[1] === 'projects' && segments[2] && segments[3] === 'workflow-draft' && segments.length === 4) {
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

      if (segments[1] === 'projects' && segments[2] && segments[3] === 'workflow-versions' && segments[4] === 'lock' && segments.length === 5 && method === 'POST') {
        if (!workflowEngine) throw new HttpError(503, '工作流编排引擎未初始化。');
        requireLocalExecutionRequest(request, server);
        const body = await readJson(request);
        const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
        const lockedBy = subject?.displayName || subject?.name || subject?.id || 'local-owner';
        respond(response, 201, workflowEngine.lockWorkflowVersion(segments[2], { label: body.label, lockedBy }));
        return true;
      }

      if (segments[1] !== 'projects' || segments[3] !== 'runs') return false;
      const projectId = segments[2];

      if (segments.length === 4 && method === 'POST') {
        requireLocalExecutionRequest(request, server);
        const input = await readJson(request);
        const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
        let effectiveMode = input.executionMode || input.automatic?.executionMode || null;
        let lockedVersion = null;
        if (input.workflowVersionId && typeof store.getWorkflowVersion === 'function') {
          lockedVersion = store.getWorkflowVersion(projectId, input.workflowVersionId);
          if (!effectiveMode) effectiveMode = lockedVersion.graph?.executionMode || 'greenfield';
        }
        if (effectiveMode === 'brownfield' && workflowEngine) {
          const run = await workflowEngine.startBrownfieldRun(projectId, {
            workflowVersionId: input.workflowVersionId,
            targetRepoPath: input.targetRepoPath ?? input.automatic?.targetRepoPath,
            sourceCommit: input.sourceCommit ?? input.automatic?.sourceCommit,
            awaitCompletion: Boolean(input.awaitCompletion),
          });
          respond(response, 201, { run });
          return true;
        }
        // Apply locked workflow version graph onto greenfield launch
        const launchInput = { ...input };
        if (lockedVersion?.graph?.nodes) {
          const meetingNode = lockedVersion.graph.nodes.find(n => n.id === 'meeting');
          const automatic = { ...(launchInput.automatic || {}) };
          if (meetingNode?.requireHumanApproval) automatic.requirePrdApproval = true;
          launchInput.automatic = automatic;
          launchInput.workflowGraph = lockedVersion.graph;
          launchInput.workflowVersionId = lockedVersion.id;
          launchInput.workflowVersionTag = lockedVersion.versionTag;
        }
        const run = await agenticDelivery.start(projectId, launchInput, subject);
        respond(response, 201, { run });
        return true;
      }

      const runId = segments[4];
      const { project, run } = store.getRun(projectId, runId);

      if (segments.length === 5 && method === 'GET') {
        respond(response, 200, { run });
        return true;
      }

      if (segments.length === 6 && segments[5] === 'events' && method === 'GET') {
        if (!sseBroker) throw new HttpError(503, 'SSE 事件服务未初始化。');
        const sinceSeq = url.searchParams.get('sinceSeq');
        sseBroker.subscribe({ request, response, projectId, runId, sinceSeq });
        return true;
      }

      if (segments.length === 6 && segments[5] === 'checkpoints' && method === 'GET') {
        const checkpoints = typeof store.listCheckpoints === 'function' ? store.listCheckpoints(runId) : [];
        respond(response, 200, { checkpoints });
        return true;
      }

      if (segments.length === 7 && segments[5] === 'control' && method === 'POST') {
        if (!workflowEngine) throw new HttpError(503, '工作流控制服务未初始化。');
        requireLocalExecutionRequest(request, server);
        const body = await readJson(request);
        const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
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

      if (segments.length === 7 && segments[5] === 'artifacts' && method === 'GET') {
        const artifact = (run.artifacts || []).find(item => item.name === segments[6]);
        if (!artifact) throw new HttpError(404, '产物尚未生成或不存在。');
        const headers = url.searchParams.get('download') === '1'
          ? { 'Content-Disposition': `attachment; filename="${artifact.name}"` }
          : {};
        respond(response, 200, artifact.content, artifactContentType(artifact.name), headers);
        return true;
      }

      if (segments.length === 7 && segments[5] === 'automatic' && segments[6] === 'approve-prd' && method === 'POST') {
        requireLocalExecutionRequest(request, server);
        const body = await readJson(request);
        const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
        respond(response, 200, await agenticDelivery.approvePrd(projectId, runId, body, subject));
        return true;
      }

      if (segments[5] === 'automatic-delivery') {
        requireLocalExecutionRequest(request, server);
        if (segments.length === 6 && method === 'GET') {
          const mayStop = !teamAccess || teamAccess.identity(request.headers.cookie)?.role === 'owner';
          respond(response, 200, await agenticDelivery.status(project, run, { mayStop }));
          return true;
        }
        if (segments.length === 7 && segments[6] === 'approve-prd' && method === 'POST') {
          const body = await readJson(request);
          const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
          respond(response, 200, await agenticDelivery.approvePrd(projectId, runId, body, subject));
          return true;
        }
        if (segments.length === 7 && segments[6] === 'stop' && method === 'POST') {
          dataFields(await readJson(request), []);
          const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
          respond(response, 202, await agenticDelivery.stop(projectId, runId, subject));
          return true;
        }
        if (segments.length === 7 && segments[6] === 'download' && method === 'GET') {
          const file = await agenticDelivery.download(project, run);
          respond(response, 200, file.bytes, 'application/zip', {
            'Content-Disposition': `attachment; filename="delivery.zip"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
          });
          return true;
        }
        if (segments.length === 7 && segments[6] === 'verify-archive' && method === 'POST') {
          respond(response, 200, await agenticDelivery.verifyArchive(project, run));
          return true;
        }
        if (segments.length === 7 && segments[6] === 'manifest' && method === 'GET') {
          respond(response, 200, { manifest: await agenticDelivery.manifest(project, run) });
          return true;
        }
        if (segments.length === 7 && segments[6] === 'file' && method === 'GET') {
          respond(response, 200, await agenticDelivery.readArchiveFile(project, run, url.searchParams.get('path') || ''));
          return true;
        }
        if (segments.length === 7 && segments[6] === 'preview' && method === 'POST') {
          const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
          respond(response, 200, { preview: await agenticDelivery.startPreview(project, run, subject) });
          return true;
        }
        if (segments.length === 7 && segments[6] === 'stop-preview' && method === 'POST') {
          const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
          respond(response, 200, { preview: await agenticDelivery.stopPreview(project, run, subject) });
          return true;
        }
        if (segments.length === 7 && segments[6] === 'iterate' && method === 'POST') {
          const body = await readJson(request);
          const subject = teamAccess ? teamAccess.executionSubject(request.headers.cookie) : createLocalExecutionSubject();
          respond(response, 201, { run: await agenticDelivery.iterate(projectId, runId, body, subject) });
          return true;
        }
      }

      throw new HttpError(404, '未找到该运行接口。');
    },
  };
}

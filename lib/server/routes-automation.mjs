import { HttpError } from '../core/documents.mjs';
import { readJson, requireLocalExecutionRequest, respond } from './http-utils.mjs';
import { handleGithubWebhook, MAX_WEBHOOK_BYTES } from '../integrations/github-webhook.mjs';
import { assertCandidateRevisionReleaseSafe, getCurrentCandidateRevision } from '../agentic/workflow/candidate-revision.mjs';

async function readRawBody(request, maxBytes = MAX_WEBHOOK_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) throw new HttpError(413, '请求正文超出上限。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function enqueueMergeItem({ request, response, server, store, mergeQueue, projectId }) {
  requireLocalExecutionRequest(request, server);
  const body = await readJson(request);
  const runId = String(body.runId || '').trim();
  const { run } = store.getRun(projectId, runId);
  assertCandidateRevisionReleaseSafe(run);
  const rev = getCurrentCandidateRevision(run);
  const item = mergeQueue.enqueue({
    projectId,
    runId,
    candidateRevisionId: rev.revisionId,
    candidateCommitSha: String(body.candidateCommitSha || rev.headCommitSha || ''),
    branchName: String(body.branchName || run.gitBranch || ''),
    targetBranch: String(body.targetBranch || 'main'),
    verificationPolicyDigest: String(body.verificationPolicyDigest || rev.verificationPolicyDigest || ''),
    evidenceDigest: String(body.evidenceDigest || run.nodeTraces?.release?.evidence?.digest || ''),
  });
  respond(response, 201, { item });
  return true;
}

async function handleMergeQueue(ctx) {
  const { request, response, server, store, mergeQueue, segments, method, projectId } = ctx;
  store.get(projectId);
  if (!mergeQueue) throw new HttpError(503, '合并队列未初始化。');
  if (segments.length === 4 && method === 'GET') {
    respond(response, 200, { items: mergeQueue.list({ projectId }) });
    return true;
  }
  if (segments.length === 4 && method === 'POST') return enqueueMergeItem(ctx);
  if (segments.length === 6 && segments[5] === 'cancel' && method === 'POST') {
    requireLocalExecutionRequest(request, server);
    respond(response, 200, { item: mergeQueue.cancel(segments[4]) });
    return true;
  }
  return false;
}

async function handleAutomationWebhook({ request, response, automationHub, projectId, options }) {
  const rawBody = await readRawBody(request, MAX_WEBHOOK_BYTES);
  const secret = String(options?.githubWebhookSecret || process.env.TASKFLOW_GITHUB_WEBHOOK_SECRET || '');
  if (!secret) throw new HttpError(503, '未配置 GitHub Webhook 密钥。');
  const result = handleGithubWebhook({
    rawBody, headers: request.headers, secret, projectId,
    allowedRepos: options?.allowedGithubRepos || [], automationHub,
  });
  respond(response, result.accepted ? 202 : 200, result);
  return true;
}

async function handleAutomationWrite(ctx, sub) {
  const { request, response, server, automationHub, method, projectId } = ctx;
  requireLocalExecutionRequest(request, server);
  const body = await readJson(request);
  if (sub === 'policy' && method === 'PUT') {
    respond(response, 200, { policy: automationHub.setPolicy(projectId, body) });
    return true;
  }
  if (sub === 'kill-switch' && method === 'POST') {
    respond(response, 200, automationHub.setKillSwitch(projectId, body.active !== false));
    return true;
  }
  if (sub === 'schedules' && method === 'POST') {
    respond(response, 201, { schedule: automationHub.createSchedule({ projectId, ...body }) });
    return true;
  }
  return false;
}

async function handleAutomation(ctx) {
  const { response, store, automationHub, segments, method, projectId } = ctx;
  store.get(projectId);
  if (!automationHub) throw new HttpError(503, '自动化调度中心未初始化。');
  const sub = segments[4] || '';
  if (segments.length === 4 && method === 'GET') {
    respond(response, 200, {
      policy: automationHub.getPolicy(projectId),
      schedules: automationHub.listSchedules(projectId),
      intents: automationHub.listIntents(projectId),
    });
    return true;
  }
  if (segments.length === 6 && sub === 'webhooks' && segments[5] === 'github' && method === 'POST') {
    return handleAutomationWebhook(ctx);
  }
  if (segments.length !== 5) return false;
  return handleAutomationWrite(ctx, sub);
}

async function handleMicroIterate({ request, response, server, store, microIteration, segments, method, projectId }) {
  const runId = segments[4];
  if (!runId || !microIteration) return false;
  if (segments.length === 7 && segments[5] === 'micro-iterate' && segments[6] === 'scope' && method === 'POST') {
    requireLocalExecutionRequest(request, server);
    const { run } = store.getRun(projectId, runId);
    const body = await readJson(request);
    const scope = microIteration.proposeScope({
      run, projectId, runId, actor: 'local-owner',
      candidatePaths: Array.isArray(body.candidatePaths) ? body.candidatePaths : [],
      annotations: Array.isArray(body.annotations) ? body.annotations : [],
      designSelections: Array.isArray(body.designSelections) ? body.designSelections : [],
    });
    respond(response, 201, scope);
    return true;
  }
  return false;
}

export function createAutomationRouter(services) {
  return {
    async handle(input) {
      const { segments } = input;
      if (segments[1] !== 'projects' || !segments[2]) return false;
      const ctx = { ...services, ...input, projectId: segments[2] };
      if (segments[3] === 'merge-queue') return handleMergeQueue(ctx);
      if (segments[3] === 'automation') return handleAutomation(ctx);
      if (segments[3] === 'runs' && segments[5] === 'micro-iterate') return handleMicroIterate(ctx);
      return false;
    },
  };
}

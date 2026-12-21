import { digest, hashJson } from '../lib/agentic/workspace/library.mjs';
import { storedEvidenceAvailable } from '../lib/agentic/workflow/evidence-policy.mjs';
import { evaluateReleasePrerequisites } from '../lib/agentic/workflow/node-registry.mjs';
import { inspectLocalGitRepo } from '../lib/runtime/git-worktree.mjs';
import { matchesUnityBaseline } from '../lib/runtime/unity-baseline.mjs';
import { summarizeCoordination } from '../lib/agentic/workflow/stage-summary.mjs';

function failedStep(run, phase) {
  if (phase !== 'acceptance' || run.automaticDelivery.status !== 'failed') return;
  if (run.workflowGraph?.nodes?.some((n) => n.id === phase)) return;
  return ['review', 'e2e_test', 'api_test'].find((id) => run.nodeTraces?.[id]?.status === 'failed');
}

function activeStep(run) {
  if (run.pendingHumanNodeId) return run.pendingHumanNodeId;
  if (run.executionMode === 'brownfield') return run.currentNodeId;
  const phase = run.automaticDelivery?.phase;
  if (phase === 'awaiting_prd_approval') return 'meeting';
  const failed = failedStep(run, phase);
  if (failed) return failed;
  if (phase && run.nodeTraces?.[phase]) return phase;
  const active = Object.values(run.nodeTraces ?? {}).find((t) => ['running', 'failed'].includes(t.status));
  return active?.nodeId || run.currentNodeId || phase;
}

function describeNodes(run) {
  const traces = run.nodeTraces ?? {};
  // On standard workflow failure the controller may record a phase marker
  // beside the actual API / E2E / review nodes. An explicit graph owns its IDs.
  const nodes =
    run.workflowGraph?.nodes ??
    Object.keys(traces)
      .filter(
        (id) =>
          !(id === 'acceptance' && traces[id].status === 'pending' && !traces[id].attempt && traces.review),
      )
      .map((id) => ({ id }));
  const activeId = activeStep(run);
  return nodes
    .filter((n) => n.enabled !== false)
    .slice(0, 64)
    .map(({ id, title }) => {
      const t = traces[id] ?? {};
      const pending = (t.status ?? 'pending') === 'pending' && id === activeId && run.status === 'running';
      return {
        id,
        title: title || t.title || id,
        status: pending ? 'running' : (t.status ?? 'pending'),
        attempt: t.attempt || 0,
        evidence: t.evidence?.digest,
      };
    });
}

function describeChecks(verification) {
  return ['http', 'browserSuite', 'contractSuite'].flatMap((id) => {
    const suite = verification?.[id];
    if (!suite) return [];
    const { passed, failed, skipped, notRun } = suite;
    const cases = (suite.cases ?? [])
      .slice(0, 10)
      .map((c) => String(c.name || c.id || '').slice(0, 96))
      .filter(Boolean);
    return [{ id, passed, failed, skipped, notRun, cases }];
  });
}

async function verifyRepository(run, store, commit) {
  const receipt = run.releaseReceipt;
  if (
    !commit ||
    receipt?.candidateCommit !== commit ||
    receipt.projectId !== run.projectId ||
    receipt.runId !== run.id ||
    receipt.executionMode !== 'brownfield' ||
    receipt.verdict !== 'passed' ||
    receipt.releaseVerificationStatus !== 'checks_passed' ||
    run.nodeTraces?.release?.status !== 'passed'
  )
    return false;
  return (
    evaluateReleasePrerequisites(run, { requireCompletedRelease: true }).ok &&
    (await storedEvidenceAvailable(run, store))
  );
}

function outcome(verified, repo) {
  if (!verified) return '执行已结束，交付凭据或文件未通过核对。';
  return repo ? '仓库候选已通过研发验收，尚未合并' : '正式交付包已通过验收、解包复验与摘要核对';
}

// Read the saved version through the same release authority as the Download
// button. A model statement or a final status is never a release receipt.
async function verifyRelease({ store, agenticDelivery }, run, repo, commit) {
  try {
    if (repo) return await verifyRepository(run, store, commit);
    const zip = await agenticDelivery.download(null, run);
    return Boolean(
      zip.sha256 && zip.sha256 === run.automaticDelivery.delivery?.sha256 && digest(zip.bytes) === zip.sha256,
    );
  } catch {
    return false;
  }
}

function progressMessage(ad) {
  const message = String(
    ad.error?.message ||
      ad.error ||
      ad.progress?.message ||
      ad.message ||
      '开发流程正在更新，请查看节点进度。',
  ).slice(0, 600);
  const limit = /^Reached max coding attempts \((\d+)\) without passing independent acceptance\.$/u.exec(
    message,
  );
  return limit ? `已完成 ${limit[1]} 轮编码，独立验收仍未通过，交付和后续任务已暂停。` : message;
}

function attemptHistory(ad) {
  return (ad.attempts ?? []).map((attempt, i) => ({
    number: i + 1,
    routing: attempt.routing,
  }));
}

function failedAttempt(ad) {
  const last = ad.attempts?.at(-1);
  if (!last?.candidateCommit) return undefined;
  const blockers = (last.review?.issues ?? []).filter((issue) => issue.severity === 'blocking');
  return {
    commit: last.candidateCommit,
    checks: describeChecks({
      http: last.http,
      browserSuite: last.browser,
      contractSuite: last.contract,
    }),
    count: blockers.length,
    blockers: blockers.slice(0, 8).map((issue) => ({
      category: issue.category,
      title: String(issue.title || issue.key || '待复核').slice(0, 140),
    })),
  };
}

function priorBatches(run) {
  const active = new Set(
    Object.values(run.taskStatuses ?? {})
      .filter((task) => task?.executionMode === 'parallel')
      .map((task) => task.parallelBatchId),
  );
  return (run.parallelIntegration?.batches ?? [])
    .filter((b) => b.batchId && b.commitSha && b.appliedTaskIds?.length && !active.has(b.batchId))
    .slice(-32)
    .map((b) => ({
      id: b.batchId,
      tasks: b.appliedTaskIds.slice(0, 32),
      commit: b.commitSha,
    }));
}

// Only the coder records actual parallel execution. A shared schedule layer
// can still be serialized at runtime, for example after a conflicting edit.
function describeWork(run) {
  if (!run.tasks?.length) return undefined;
  const batches = new Set();
  let passed = 0;
  const tasks = [];
  for (const task of run.tasks) {
    const execution = run.taskStatuses?.[task.id];
    const batch = execution?.executionMode === 'parallel' ? execution.parallelBatchId : undefined;
    if (batch) batches.add(batch);
    if (execution?.status === 'passed') passed++;
    if (tasks.length < 32) {
      tasks.push({
        id: task.id,
        title: String(task.title || task.id).slice(0, 120),
        after: task.dependsOn ?? [],
        status: execution?.status,
        batch,
        commit: execution?.commitSha,
      });
    }
  }
  return {
    total: run.tasks.length,
    passed,
    parallelBatches: batches.size,
    tasks,
  };
}

function decisions(ad) {
  return {
    strategy: ad.strategy,
    windows: ad.windows,
    recentDecisions: ad.recoveries?.slice(-4).map(({ round, action, reason }) => ({ round, action, reason })),
    inputTokens: ad.usage?.inputTokens,
    cachedInputTokens: ad.usage?.cachedInputTokens,
  };
}

function record(run, ad, repo) {
  const verification = ad.releaseVerification ?? {};
  return {
    id: run.id,
    owner: run.projectId,
    created: run.createdAt,
    parent: run.parentRunId,
    status: repo ? run.status : (ad.status ?? run.status),
    phase: activeStep(run),
    template: run.workflowTemplate ?? ad.workflowTemplate ?? 'standard',
    version: run.workflowVersionTag,
    versionId: run.workflowVersionId,
    graphHash: run.workflowGraphHash,
    revision: run.sourceRevision,
    generation: run.sourceGeneration,
    nodes: describeNodes(run),
    mode: repo ? 'brownfield' : 'greenfield',
    checks: describeChecks(verification),
    ...decisions(ad),
    calls: ad.usage?.calls,
    commit: repo ? run.brownfieldState?.brownfield?.headCommitSha : ad.delivery?.candidateCommit,
    coldStart: verification.coldStart?.skipped ? undefined : verification.coldStart?.passed,
    attempts: attemptHistory(ad),
  };
}

function skippedChecks(verification) {
  const warnings = [];
  if (verification?.coldStart?.skipped === true) warnings.push('未执行交付包冷启动检查。');
  if (verification?.browserSuite?.skipped === true) warnings.push('未运行浏览器验收套件。');
  return warnings;
}

function notes(run, status) {
  const warnings = skippedChecks(run.automaticDelivery?.releaseVerification);
  warnings.push(...(run.verificationWarnings ?? []));
  if (status === 'awaiting_prd_approval')
    warnings.push(...(run.nodeTraces?.meeting?.meetingAudit?.blockers ?? []));
  const node = run.nodeTraces?.[activeStep(run)];
  if (status === 'failed') {
    const last = node?.logs?.filter((entry) => entry.level === 'warn' || entry.level === 'error').at(-1);
    if (last?.message) warnings.push(last.message);
  }
  return warnings.slice(0, 8).map((text) => String(text).slice(0, 420));
}

function executorPlan(plan) {
  if (!plan) return undefined;
  if (!plan.nodes) return plan.executor === 'native' ? 'mixed' : 'managed';
  const modes = new Set(Object.values(plan.nodes).map((n) => n.executor));
  if (modes.size > 1) return 'mixed';
  return modes.values().next().value;
}

export function createDevelopmentAccess(app, redact = (x) => x) {
  const { store } = app;
  function find(owner, ticket) {
    return store.get(owner).runs.find((r) => r.assistantLink?.ticket === ticket)?.id;
  }
  function source(owner) {
    const { revision, generation } = store.getSourceVersion(owner);
    return { revision, generation };
  }
  function versions(owner) {
    const saved = store.listWorkflowVersions(owner);
    return saved
      .filter((v) => v.graph.executionMode === 'greenfield' && v.validation.valid)
      .sort((a, b) => b.versionNumber - a.versionNumber)
      .slice(0, 12)
      .map((v) => {
        const nodes = v.graph.nodes.filter((n) => n.enabled);
        return redact({
          id: v.id,
          tag: v.versionTag,
          label: v.label.slice(0, 120),
          digest: v.graphSha256,
          nodes: nodes.map((n) => n.id),
          approval: nodes.filter((n) => n.requireHumanApproval).map((n) => n.id),
        });
      });
  }
  async function read(owner, id) {
    const run = store.getPersistedRunSnapshot(owner, id);
    if (run.id !== id || run.projectId !== owner) throw Error('研发记录不属于当前项目。');
    const repo = run.executionMode === 'brownfield';
    const ad = run.automaticDelivery ?? {};
    const result = record(run, ad, repo);
    const completed = result.status === 'completed' && run.status === 'completed';
    const verified = completed && (await verifyRelease(app, run, repo, result.commit));
    const message = completed ? outcome(verified, repo) : progressMessage(ad);
    const archive = !repo && verified ? ad.delivery.sha256 : undefined;
    const evidence = verified
      ? hashJson([result, repo ? run.releaseReceipt : archive, ad.releaseVerification?.sourceHash])
      : undefined;
    return redact({
      ...result,
      link: run.assistantLink,
      message,
      archive,
      evidence,
      verified,
      updated: run.updatedAt,
      executor: executorPlan(run.modelSelection),
      unknownUsageCalls: ad.usage?.unknownUsageCalls,
      work: describeWork(run),
      ...summarizeCoordination(run.coordination),
      priorBatches: priorBatches(run),
      lastAttempt: result.status === 'failed' ? failedAttempt(ad) : undefined,
      warnings: notes(run, result.status).filter((warning) => warning !== message),
    });
  }
  const repository = (repoPath, expectedCommit) => inspectLocalGitRepo({ repoPath, expectedCommit });
  async function releaseFile(owner, id, archive, path) {
    const run = store.getPersistedRunSnapshot(owner, id);
    if (!archive || run.id !== id || run.projectId !== owner || run.status !== 'completed'
      || run.automaticDelivery?.delivery?.sha256 !== archive) throw Error('前置工程版本与交付包不匹配。');
    return app.agenticDelivery.readArchiveFile(null, run, path);
  }
  const unityBaseline = (root, commit) => matchesUnityBaseline(store.directory, root, commit);
  return { read, source, find, versions, repository, releaseFile, unityBaseline };
}

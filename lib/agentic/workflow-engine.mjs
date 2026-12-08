import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  SSE_EVENT_TYPES,
  createDefaultWorkflowGraphDraft,
} from '../core/contracts.mjs';
import { HttpError } from '../core/documents.mjs';
import {
  createCheckpoint,
  mergeWorktreeBranch,
  rewindToCheckpoint,
} from '../runtime/git-worktree.mjs';
import { runBrownfieldDeliveryStep } from './brownfield.mjs';
import { runParallelWorktreeCoding, selectParallelWorktreeBatch } from './parallel-coder.mjs';
import { createPipelineTracer, digestText } from './context.mjs';
import { runRequirementsMeeting } from './meeting.mjs';
import { runDesignReviewGate } from './design-review.mjs';
import {
  computeCpmSchedule,
  generatePmTaskPlan,
  normalizeSpec,
  renderArchitectureMarkdown,
  renderSchedulePlanMarkdown,
  renderSpecMarkdown,
  renderTasksMarkdown,
} from './planning.mjs';
import { buildSpecMessages } from './prompts/spec.mjs';
import { buildPmPlanMessages } from './prompts/planning.mjs';
import { extractJsonObject, summarizeReceipts } from './llm.mjs';
import { reviewCandidateAndTests } from './acceptance/review.mjs';
import { buildPspPostmortemReport, buildRtmMatrix } from './reports.mjs';
import {
  analyzeChangeImpact,
  hashWorkflowGraph,
  normalizeWorkflowGraphDraft,
  validateWorkflowGraph,
} from './workflow-validator.mjs';

function orderedNodeIds(draft) {
  const val = validateWorkflowGraph(draft);
  const flat = (val.layers || []).flat();
  if (flat.length) return flat;
  return (draft.nodes || []).map(n => n.id);
}

/**
 * Editable Workflow & Controllable State-Machine Engine (Contract B).
 *
 * Provides:
 * - Workflow Draft persistence, 3-level static validation, Change Impact analysis, and immutable Version Locking
 * - State-machine execution for brownfield Git Worktree runs (respecting edited node enablement & arbitrary human gates)
 * - Runtime controls: pause, resume, human-decision (approve/revise/reject), retry-node, and checkpoint rollback
 */
export function createWorkflowEngine({
  store,
  sseBroker = null,
  worktreesRoot,
  resolveLlm,
  agenticDelivery = null,
} = {}) {
  const activeControllers = new Map();
  const pauseRequested = new Set();

  function emitSse({ projectId, runId, nodeId = null, eventType, data = {}, actor = 'workflow-engine' }) {
    if (!sseBroker) return;
    sseBroker.publish({ projectId, runId, nodeId, eventType, data, actor });
  }

  function getOrInitDraft(projectId) {
    store.get(projectId);
    const existing = typeof store.getWorkflowDraft === 'function' ? store.getWorkflowDraft(projectId) : null;
    if (existing) return normalizeWorkflowGraphDraft(existing, projectId);
    return createDefaultWorkflowGraphDraft({ projectId });
  }

  function getWorkflowDraftState(projectId) {
    const draft = getOrInitDraft(projectId);
    const versions = typeof store.listWorkflowVersions === 'function' ? store.listWorkflowVersions(projectId) : [];
    const validation = validateWorkflowGraph(draft);
    return { draft, versions, validation };
  }

  function saveWorkflowDraftState(projectId, { draft: rawDraft, changedNodeIds = [] } = {}) {
    store.get(projectId);
    if (!rawDraft || typeof rawDraft !== 'object') {
      throw new HttpError(400, '请提供有效的工作流草稿 draft 对象。');
    }
    const previous = getOrInitDraft(projectId);
    const draft = normalizeWorkflowGraphDraft(rawDraft, projectId);
    const impact = analyzeChangeImpact(previous, draft, changedNodeIds);
    const validation = validateWorkflowGraph(draft);
    validation.affectedDownstreamIds = impact.affectedDownstreamIds;
    if (typeof store.saveWorkflowDraft === 'function') {
      store.saveWorkflowDraft(projectId, draft);
    }
    const versions = typeof store.listWorkflowVersions === 'function' ? store.listWorkflowVersions(projectId) : [];
    return { draft, versions, validation, impact };
  }

  function lockWorkflowVersion(projectId, { label = '', lockedBy = 'local-owner' } = {}) {
    const draft = getOrInitDraft(projectId);
    const validation = validateWorkflowGraph(draft);
    if (!validation.valid) {
      const error = new HttpError(422, `工作流静态校验未通过（${validation.issues.filter(i => i.level === 'error').length} 项阻断错误），禁止锁定版本。`);
      error.validation = validation;
      throw error;
    }
    const graphSha256 = hashWorkflowGraph(draft);
    const version = store.saveWorkflowVersion(projectId, {
      label: String(label || '').trim() || `工作流锁版（${draft.executionMode}）`,
      graph: draft,
      validation,
      graphSha256,
      lockedBy,
    });
    const updatedDraft = { ...draft, baseVersionTag: version.versionTag };
    store.saveWorkflowDraft(projectId, updatedDraft);
    store.appendAuditEvent?.({
      projectId,
      eventType: 'workflow.version_locked',
      actor: lockedBy,
      payload: { versionId: version.id, versionTag: version.versionTag, graphSha256 },
    });
    return { version };
  }

  async function persistRun(projectId, runId, mutate) {
    const { project, run } = store.getRun(projectId, runId);
    const now = new Date().toISOString();
    mutate(run, now, project);
    run.updatedAt = now;
    project.updatedAt = now;
    await store.save(project);
    return run;
  }

  /**
   * Executes or resumes a state-machine driven brownfield run (Git Worktree incremental dev).
   */
  async function executeBrownfieldStateMachine({
    projectId,
    runId,
    startFromNodeId = null,
    humanFeedback = null,
  }) {
    const { project, run } = store.getRun(projectId, runId);
    const graph = run.workflowGraph || createDefaultWorkflowGraphDraft({
      projectId,
      executionMode: 'brownfield',
      targetRepoPath: run.targetRepoPath,
      sourceCommit: run.baseCommitSha,
    });
    const nodeById = new Map(graph.nodes.map(n => [n.id, n]));
    const sequence = orderedNodeIds(graph);

    const ac = new AbortController();
    activeControllers.set(runId, ac);
    pauseRequested.delete(runId);

    const receipts = Array.isArray(run.brownfieldState?.receipts) ? [...run.brownfieldState.receipts] : [];
    const tracer = createPipelineTracer({
      initialNodeTraces: run.nodeTraces ?? null,
      initialArtifacts: run.artifacts ?? null,
      onUpdate: ({ nodeTraces, artifacts }) => {
        run.nodeTraces = nodeTraces;
        run.artifacts = artifacts;
      },
    });

    const syncNow = async (statusOverride = null, currentNodeId = null) => {
      await persistRun(projectId, runId, r => {
        if (statusOverride) r.status = statusOverride;
        if (currentNodeId !== null) r.currentNodeId = currentNodeId;
        r.nodeTraces = tracer.snapshot();
        r.artifacts = tracer.listArtifacts();
        r.automaticDelivery = {
          ...(r.automaticDelivery || {}),
          engine: 'agentic',
          executionMode: 'brownfield',
          status: r.status,
          phase: r.currentNodeId || r.status,
          usage: summarizeReceipts(receipts),
          updatedAt: new Date().toISOString(),
        };
      });
    };

    const startIndex = startFromNodeId ? Math.max(0, sequence.indexOf(startFromNodeId)) : 0;
    const requirements = String(project.source?.content || '').trim();
    const state = run.brownfieldState || {};
    run.brownfieldState = state;
    run.controlMetrics = run.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 };

    emitSse({
      projectId,
      runId,
      eventType: SSE_EVENT_TYPES.RUN_STATUS,
      data: { status: 'running', executionMode: 'brownfield', workflowVersionTag: run.workflowVersionTag || null },
    });

    try {
      for (let i = startIndex; i < sequence.length; i += 1) {
        const nodeId = sequence[i];
        const cfg = nodeById.get(nodeId);
        if (!cfg) continue;

        if (pauseRequested.has(runId)) {
          run.controlMetrics.pauses += 1;
          await syncNow('paused', nodeId);
          emitSse({
            projectId,
            runId,
            nodeId,
            eventType: SSE_EVENT_TYPES.RUN_STATUS,
            data: { status: 'paused', message: `已在节点 ${nodeId} 前安全暂停，可随时恢复执行。` },
          });
          return store.getRun(projectId, runId).run;
        }

        if (cfg.enabled === false) {
          tracer.finishNode(nodeId, { status: 'skipped', summary: '用户已在可编辑流程中禁用该节点，状态机自动跳过。' });
          emitSse({ projectId, runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'skipped' } });
          await syncNow('running', nodeId);
          continue;
        }

        // Skip already-passed nodes when resuming unless explicitly restarting from this node
        const existingTrace = tracer.snapshot()[nodeId];
        if (!startFromNodeId && existingTrace?.status === 'passed' && nodeId !== 'intake') {
          continue;
        }

        const attemptStartedAt = new Date().toISOString();
        const attemptId = `att-${randomUUID().slice(0, 8)}`;
        const t0 = Date.now();
        store.recordNodeAttempt?.(runId, {
          id: attemptId,
          nodeId,
          attemptNo: (existingTrace?.attempt || 0) + 1,
          status: 'running',
          startedAt: attemptStartedAt,
        });
        tracer.startNode(nodeId, { attempt: (existingTrace?.attempt || 0) + 1 });
        emitSse({ projectId, runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'running', title: cfg.title } });
        await syncNow('running', nodeId);

        if (nodeId === 'intake') {
          tracer.registerArtifact({
            nodeId: 'intake',
            name: 'requirements.md',
            title: '原始增量需求快照',
            stageId: 'intake',
            kind: 'markdown',
            content: requirements,
          });
          tracer.finishNode('intake', { summary: `已锁定增量需求与基线提交 ${String(run.baseCommitSha || '').slice(0, 10)}。` });
        } else if (nodeId === 'meeting') {
          const meeting = await runRequirementsMeeting({
            llm: resolveLlm('spec'),
            requirements,
            revisionFeedback: startFromNodeId === 'meeting' ? humanFeedback : null,
            previousPrd: state.meeting?.prd || null,
            parentBaselineId: state.meeting?.baseline?.baselineId || null,
            round: (state.meeting?.round || 0) + 1,
            enableCritiqueRound: graph.enableCrossCritique !== false,
            tracer,
            signal: ac.signal,
          });
          state.meeting = meeting;
          receipts.push(...(meeting.receipts || []));
          tracer.registerArtifact({ nodeId: 'meeting', name: 'meeting-minutes.md', title: '多角色需求会议纪要（含交叉质疑）', stageId: 'spec', kind: 'markdown', content: meeting.minutesMarkdown });
          tracer.registerArtifact({ nodeId: 'meeting', name: 'prd.md', title: '收敛 PRD 基线', stageId: 'spec', kind: 'markdown', content: meeting.prdMarkdown });
          tracer.finishNode('meeting', {
            summary: `完成三席提案${graph.enableCrossCritique === false ? '' : `与交叉质疑（${meeting.critiques?.length ?? 0} 条）`}，基线 ${meeting.baseline?.baselineId}。`,
            meetingAudit: {
              enableCrossCritique: graph.enableCrossCritique !== false,
              critiques: meeting.critiques || [],
              evidenceAudit: meeting.evidenceAudit || null,
              baseline: meeting.baseline || null,
            },
          });
        } else if (nodeId === 'spec') {
          const messages = buildSpecMessages({ requirements, meeting: state.meeting || null });
          const res = await resolveLlm('spec').chat({ signal: ac.signal, role: 'spec', purpose: 'design_spec', jsonMode: true, maxOutputTokens: 4096, messages });
          if (res.receipt) receipts.push(res.receipt);
          let parsed = {};
          try { parsed = extractJsonObject(res.content); } catch { /* fallback */ }
          const { spec, specHash } = normalizeSpec(parsed, requirements);
          state.spec = spec;
          state.specHash = specHash;
          run.spec = spec;
          run.specRevision = specHash;
          tracer.registerArtifact({ nodeId: 'spec', name: 'spec.md', title: '增量设计规格', stageId: 'spec', kind: 'markdown', content: renderSpecMarkdown(spec, requirements) });
          tracer.finishNode('spec', { summary: `生成 ${spec.requirements?.length ?? 0} 条增量需求条款。` });
        } else if (nodeId === 'planning') {
          const taskPlan = await generatePmTaskPlan({
            llm: resolveLlm('planning'),
            requirements,
            spec: state.spec || { title: project.name, summary: requirements, requirements: [] },
            workflowTemplate: 'standard',
            tracer,
            signal: ac.signal,
          });
          if (taskPlan.receipt) receipts.push(taskPlan.receipt);
          const schedule = taskPlan.schedule || computeCpmSchedule(taskPlan.tasks);
          state.taskPlan = taskPlan;
          state.schedule = schedule;
          run.tasks = taskPlan.tasks;
          run.schedule = schedule;
          tracer.registerArtifact({ nodeId: 'planning', name: 'architecture.md', title: '增量架构设计', stageId: 'architecture', kind: 'markdown', content: renderArchitectureMarkdown(taskPlan.architecture, state.spec || { title: project.name }) });
          tracer.registerArtifact({ nodeId: 'planning', name: 'tasks.md', title: '增量任务拆解', stageId: 'tasks', kind: 'markdown', content: renderTasksMarkdown(taskPlan.tasks, state.spec || { title: project.name }) });
          tracer.registerArtifact({ nodeId: 'planning', name: 'schedule-plan.md', title: 'PERT/CPM 进度计划', stageId: 'tasks', kind: 'markdown', content: renderSchedulePlanMarkdown(schedule) });
          tracer.finishNode('planning', { summary: `拆解 ${taskPlan.tasks.length} 项增量任务，关键路径工期 ${schedule.totalExpectedHours}h。` });
        } else if (nodeId === 'design_review') {
          const dr = await runDesignReviewGate({
            llm: resolveLlm('review'),
            requirements,
            spec: state.spec || { title: project.name, summary: requirements, requirements: [] },
            taskPlan: state.taskPlan || { tasks: [] },
            schedule: state.schedule || null,
            tracer,
            signal: ac.signal,
          });
          state.designReview = dr;
          receipts.push(...(dr.receipts || []));
          tracer.registerArtifact({ nodeId: 'design_review', name: 'design-review-report.md', title: '前置设计评审报告', stageId: 'review', kind: 'markdown', content: dr.designReviewMarkdown });
          tracer.registerArtifact({ nodeId: 'design_review', name: 'test-plan.md', title: '测试计划与矩阵', stageId: 'review', kind: 'markdown', content: dr.testPlanMarkdown });
          tracer.registerArtifact({ nodeId: 'design_review', name: 'risk-register.md', title: 'RMMM 风险登记册', stageId: 'review', kind: 'markdown', content: dr.riskRegisterMarkdown });
          tracer.finishNode('design_review', { summary: `前置设计评审完成（${dr.verdict}），识别 ${dr.risks.length} 项风险。` });
        } else if (nodeId === 'coding') {
          const parallelTasks = selectParallelWorktreeBatch(state.taskPlan?.tasks || []);
          const mergedReqs = humanFeedback ? `${requirements}\n\n## 人工补充指令\n${humanFeedback}` : requirements;
          const bf = parallelTasks.length >= 2
            ? await runParallelWorktreeCoding({
              llmForRole: resolveLlm,
              repoPath: graph.targetRepoPath,
              sourceCommit: graph.sourceCommit || null,
              requirements: mergedReqs,
              spec: state.spec || null,
              tasks: parallelTasks,
              worktreesRoot,
              runId,
              tracer,
              signal: ac.signal,
            })
            : await runBrownfieldDeliveryStep({
              llm: resolveLlm('coding'),
              repoPath: graph.targetRepoPath,
              sourceCommit: graph.sourceCommit || null,
              requirements: mergedReqs,
              spec: state.spec || null,
              taskPlan: state.taskPlan || null,
              worktreesRoot,
              runId,
              tracer,
              signal: ac.signal,
            });
          state.brownfield = bf;
          receipts.push(...(bf.receipts || []));
          run.worktreePath = bf.worktreePath;
          run.gitBranch = bf.branchName;
          run.baseCommitSha = bf.baseCommitSha;
          run.brownfieldDiff = bf.diff;
          run.brownfieldTechStack = bf.inspection?.techStack || null;
          run.parallelIntegration = bf.parallelSummary || null;
          if (bf.checkpoint) {
            const cp = store.recordCheckpoint?.(runId, {
              nodeId: 'coding',
              label: bf.parallelSummary
                ? `多 Worktree 集成提交（${bf.parallelSummary.workerCount} 路 / ${bf.diff.changedFiles.length} 文件）`
                : `Worktree 编码提交 (${bf.diff.changedFiles.length} 文件)`,
              gitCommitSha: bf.checkpoint.commitSha,
              gitTag: bf.checkpoint.gitTag,
            });
            emitSse({
              projectId,
              runId,
              nodeId: 'coding',
              eventType: SSE_EVENT_TYPES.CHECKPOINT_CREATED,
              data: { checkpointId: cp?.id, gitTag: bf.checkpoint.gitTag, gitCommitSha: bf.checkpoint.commitSha },
            });
          }
          tracer.finishNode('coding', {
            summary: bf.parallelSummary
              ? `多 Worktree 真并行编码（${bf.parallelSummary.workerCount} 路 → ${bf.branchName}）修改 ${bf.diff.changedFiles.length} 文件，集成测试${bf.ok ? '通过' : '失败'}。`
              : `隔离 Worktree（${bf.branchName}）修改 ${bf.diff.changedFiles.length} 文件，测试${bf.ok ? '通过' : '失败'}。`,
          });
        } else if (nodeId === 'api_test') {
          const testResult = state.brownfield?.testResult || { ok: false, exitCode: 1, command: 'npm test', stdout: '', stderr: '未执行编码阶段' };
          tracer.registerArtifact({
            nodeId: 'api_test',
            name: 'brownfield-test.log',
            title: '目标仓库自有测试执行日志',
            stageId: 'export',
            kind: 'log',
            content: `$ ${testResult.command}\nexitCode=${testResult.exitCode} (${testResult.durationMs || 0}ms)\n\n${testResult.stdout || ''}\n${testResult.stderr || ''}`.trim(),
          });
          if (!testResult.ok) {
            tracer.finishNode('api_test', { status: 'failed', summary: `目标仓库测试命令失败（exit ${testResult.exitCode}）` });
            throw new Error(`目标仓库测试失败（exit ${testResult.exitCode}）`);
          }
          tracer.finishNode('api_test', { summary: `目标仓库自带测试（${testResult.command}）全部通过（${testResult.durationMs || 0}ms）。` });
        } else if (nodeId === 'review') {
          const diff = state.brownfield?.diff || { changedFiles: [], statSummary: '', patch: '' };
          const filesForReview = [{ path: 'brownfield-diff.patch', content: diff.patch || '# No diff\n' }];
          const testOk = Boolean(state.brownfield?.testResult?.ok);
          const reviewOut = await reviewCandidateAndTests({
            llm: resolveLlm('review'),
            requirements,
            candidateFiles: filesForReview,
            httpTestCode: state.brownfield?.testResult?.command || 'npm test',
            browserTestCode: '',
            executionResult: {
              allPassed: testOk,
              http: { ok: testOk, passed: testOk ? 1 : 0, failed: testOk ? 0 : 1, failures: [], log: state.brownfield?.testResult?.stdout || '' },
              browserSuite: { ok: true, skipped: true, passed: 0, failed: 0, failures: [], log: '' },
              consoleErrors: [],
            },
            attempt: 1,
            round: 1,
            candidateCommit: state.brownfield?.headCommitSha || '',
            parallelSeats: true,
            tracer,
            signal: ac.signal,
          });
          state.review = reviewOut.review;
          if (reviewOut.receipts) receipts.push(...reviewOut.receipts);
          tracer.registerArtifact({ nodeId: 'review', name: 'review-report-r1.md', title: '三席并行 Diff 代码审查报告', stageId: 'export', kind: 'markdown', content: reviewOut.reportMarkdown });
          tracer.finishNode('review', { summary: `三席并审完成：${reviewOut.review?.verdict || 'pass'}（阻塞 ${reviewOut.review?.blockingCodeDefects?.length ?? 0} 条）。` });
        } else if (nodeId === 'release') {
          const rtm = buildRtmMatrix({
            prd: state.meeting?.prd || null,
            spec: state.spec || null,
            tasks: state.taskPlan?.tasks || [],
            candidateFiles: (state.brownfield?.diff?.changedFiles || []).map(p => ({ path: p, content: '' })),
            testPlan: state.designReview?.testPlan || null,
            attempts: [{ attempt: 1, execution: { ok: Boolean(state.brownfield?.testResult?.ok) } }],
            review: state.review || null,
          });
          const psp = buildPspPostmortemReport({
            nodeTraces: tracer.snapshot(),
            schedule: state.schedule || null,
            staticAudit: null,
            bugTracker: [],
            attempts: [{ attempt: 1, ok: Boolean(state.brownfield?.testResult?.ok) }],
            usage: summarizeReceipts(receipts),
            controlMetrics: run.controlMetrics,
            workflowVersionTag: run.workflowVersionTag || 'v1.0',
          });
          run.rtm = rtm;
          run.psp = psp;
          tracer.registerArtifact({ nodeId: 'release', name: 'rtm-matrix.md', title: '端到端 RTM 需求追踪矩阵', stageId: 'export', kind: 'markdown', content: rtm.markdown });
          tracer.registerArtifact({ nodeId: 'release', name: 'psp-postmortem.md', title: 'PSP 过程度量与复盘报告', stageId: 'export', kind: 'markdown', content: psp.markdown });
          tracer.finishNode('release', { summary: `存量仓库增量改造完成，候选分支 ${run.gitBranch || ''} 已就绪。` });
        } else {
          // Custom task / checkpoint / human_gate node inserted by user in editable workflow
          if (cfg.kind === 'checkpoint' && run.worktreePath) {
            const cpRes = await createCheckpoint({ worktreePath: run.worktreePath, runId, nodeId, message: `chore(${runId}): custom checkpoint ${nodeId}` });
            store.recordCheckpoint?.(runId, { nodeId, label: cfg.title, gitCommitSha: cpRes.commitSha, gitTag: cpRes.gitTag });
          }
          tracer.finishNode(nodeId, { summary: `自定义节点「${cfg.title}」执行完成。` });
        }

        store.recordNodeAttempt?.(runId, {
          id: attemptId,
          nodeId,
          attemptNo: (existingTrace?.attempt || 0) + 1,
          status: 'passed',
          startedAt: attemptStartedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - t0,
          summary: tracer.snapshot()[nodeId]?.summary || '',
        });
        emitSse({
          projectId,
          runId,
          nodeId,
          eventType: SSE_EVENT_TYPES.NODE_STATUS,
          data: { status: 'passed', summary: tracer.snapshot()[nodeId]?.summary || '' },
        });

        // Arbitrary Human Approval Gate configured on this node!
        const skipGateBecauseJustApproved = startFromNodeId === nodeId && humanFeedback === '__APPROVED__';
        if ((cfg.requireHumanApproval || cfg.kind === 'human_gate') && !skipGateBecauseJustApproved) {
          run.controlMetrics.humanGates += 1;
          run.pendingHumanNodeId = nodeId;
          await syncNow('awaiting_human', nodeId);
          emitSse({
            projectId,
            runId,
            nodeId,
            eventType: SSE_EVENT_TYPES.RUN_STATUS,
            data: { status: 'awaiting_human', pendingNodeId: nodeId, message: `节点「${cfg.title}」已完成，等待人工确认或提出修订意见。` },
          });
          return store.getRun(projectId, runId).run;
        }
      }

      run.pendingHumanNodeId = null;
      await syncNow('completed', 'release');
      emitSse({
        projectId,
        runId,
        nodeId: 'release',
        eventType: SSE_EVENT_TYPES.RUN_STATUS,
        data: { status: 'completed', message: '存量仓库增量开发全流程验收完成。' },
      });
      return store.getRun(projectId, runId).run;
    } catch (error) {
      const msg = error?.message || String(error);
      await persistRun(projectId, runId, r => {
        r.status = 'failed';
        r.nodeTraces = tracer.snapshot();
        r.artifacts = tracer.listArtifacts();
        r.automaticDelivery = {
          ...(r.automaticDelivery || {}),
          engine: 'agentic',
          executionMode: 'brownfield',
          status: 'failed',
          error: msg,
        };
      });
      emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'failed', message: msg } });
      return store.getRun(projectId, runId).run;
    } finally {
      activeControllers.delete(runId);
    }
  }

  async function startBrownfieldRun(projectId, input = {}) {
    const project = store.get(projectId);
    let version = null;
    if (input.workflowVersionId) {
      version = store.getWorkflowVersion(projectId, input.workflowVersionId);
    }
    const graph = version
      ? structuredClone(version.graph)
      : normalizeWorkflowGraphDraft(
        {
          ...getOrInitDraft(projectId),
          executionMode: 'brownfield',
          targetRepoPath: input.targetRepoPath ?? getOrInitDraft(projectId).targetRepoPath,
          sourceCommit: input.sourceCommit ?? getOrInitDraft(projectId).sourceCommit,
        },
        projectId,
      );
    const validation = validateWorkflowGraph(graph);
    if (!validation.valid) {
      const err = new HttpError(422, `工作流校验失败：${validation.issues.find(i => i.level === 'error')?.message || '存在错误'}`);
      err.validation = validation;
      throw err;
    }

    const now = new Date().toISOString();
    const runId = randomUUID();
    const run = {
      id: runId,
      projectId,
      engine: 'agentic',
      executionMode: 'brownfield',
      workflowVersionId: version?.id ?? null,
      workflowVersionTag: version?.versionTag ?? 'draft',
      workflowGraph: graph,
      targetRepoPath: graph.targetRepoPath,
      baseCommitSha: graph.sourceCommit || null,
      status: 'running',
      currentNodeId: 'intake',
      createdAt: now,
      updatedAt: now,
      nodeTraces: createPipelineTracer().snapshot(),
      artifacts: [],
      events: [],
      brownfieldState: {},
      controlMetrics: { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 },
      automaticDelivery: {
        engine: 'agentic',
        executionMode: 'brownfield',
        status: 'running',
        phase: 'intake',
        startedAt: now,
        updatedAt: now,
      },
    };
    project.runs.push(run);
    await store.save(project);

    const promise = executeBrownfieldStateMachine({ projectId, runId }).catch(() => {});
    if (input.awaitCompletion) {
      await promise;
      return store.getRun(projectId, runId).run;
    }
    return run;
  }

  async function pauseRun(projectId, runId) {
    const { run } = store.getRun(projectId, runId);
    if (run.status !== 'running' && run.automaticDelivery?.status !== 'running') {
      throw new HttpError(409, '仅运行中的任务支持暂停。');
    }
    pauseRequested.add(runId);
    if (run.executionMode !== 'brownfield' && agenticDelivery && typeof agenticDelivery.requestPause === 'function') {
      agenticDelivery.requestPause(projectId, runId);
    }
    await persistRun(projectId, runId, r => {
      r.status = 'paused';
      r.controlMetrics = { ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }), pauses: (r.controlMetrics?.pauses || 0) + 1 };
      if (r.automaticDelivery) r.automaticDelivery.status = 'paused';
    });
    emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'paused', message: '已请求暂停，当前步骤结束后停在安全检查点。' } });
    return store.getRun(projectId, runId).run;
  }

  async function resumeRun(projectId, runId, { awaitCompletion = false } = {}) {
    const { run } = store.getRun(projectId, runId);
    const resumable = ['paused', 'interrupted_recoverable'].includes(run.status);
    if (!resumable) {
      throw new HttpError(409, `当前状态（${run.status}）不可恢复执行。`);
    }
    pauseRequested.delete(runId);
    await persistRun(projectId, runId, r => {
      r.status = 'running';
      if (r.automaticDelivery) r.automaticDelivery.status = 'running';
    });
    if (run.executionMode === 'brownfield') {
      const p = executeBrownfieldStateMachine({ projectId, runId, startFromNodeId: run.currentNodeId || null });
      if (awaitCompletion) await p;
    } else if (agenticDelivery && typeof agenticDelivery.resumeFromCheckpoint === 'function') {
      await agenticDelivery.resumeFromCheckpoint(projectId, runId);
    }
    emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'running', message: '已从断点恢复执行。' } });
    return store.getRun(projectId, runId).run;
  }

  async function humanDecision(projectId, runId, { nodeId, action, feedback = '', awaitCompletion = false } = {}, subject = null) {
    const { run } = store.getRun(projectId, runId);
    if (!['approve', 'revise', 'reject'].includes(action)) {
      throw new HttpError(400, 'action 必须为 approve、revise 或 reject。');
    }
    if (action === 'revise' && !String(feedback || '').trim()) {
      throw new HttpError(400, '选择修订（revise）时必须填写具体意见 feedback。');
    }

    // Bridge seamlessly to greenfield PRD gate when run is in awaiting_prd_approval
    if (run.status === 'awaiting_prd_approval' && agenticDelivery && typeof agenticDelivery.approvePrd === 'function') {
      if (action === 'reject') {
        await agenticDelivery.stop(projectId, runId);
        return store.getRun(projectId, runId).run;
      }
      await agenticDelivery.approvePrd(projectId, runId, { action, feedback, note: feedback }, subject);
      return store.getRun(projectId, runId).run;
    }

    if (run.status === 'awaiting_human' && run.executionMode !== 'brownfield' && agenticDelivery && typeof agenticDelivery.approveNodeGate === 'function') {
      return agenticDelivery.approveNodeGate(projectId, runId, { nodeId, action, feedback }, subject);
    }

    if (run.status !== 'awaiting_human') {
      throw new HttpError(409, `当前运行状态为 ${run.status}，未处于等待人工决策状态。`);
    }
    const targetNodeId = String(nodeId || run.pendingHumanNodeId || '');
    if (action === 'reject') {
      await persistRun(projectId, runId, r => {
        r.status = 'stopped';
        r.pendingHumanNodeId = null;
        if (r.automaticDelivery) r.automaticDelivery.status = 'stopped';
      });
      emitSse({ projectId, runId, nodeId: targetNodeId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'stopped', message: `人工驳回并终止节点 ${targetNodeId}。` } });
      return store.getRun(projectId, runId).run;
    }

    if (run.executionMode === 'brownfield') {
      const sequence = orderedNodeIds(run.workflowGraph || createDefaultWorkflowGraphDraft({ projectId, executionMode: 'brownfield' }));
      const idx = sequence.indexOf(targetNodeId);
      const nextNodeId = action === 'revise' ? targetNodeId : (sequence[idx + 1] || null);
      await persistRun(projectId, runId, r => {
        r.status = 'running';
        r.pendingHumanNodeId = null;
      });
      if (nextNodeId) {
        const p = executeBrownfieldStateMachine({
          projectId,
          runId,
          startFromNodeId: nextNodeId,
          humanFeedback: action === 'revise' ? feedback : '__APPROVED__',
        });
        if (awaitCompletion) await p;
      } else {
        await persistRun(projectId, runId, r => { r.status = 'completed'; });
      }
    }
    return store.getRun(projectId, runId).run;
  }

  async function retryNode(projectId, runId, { nodeId, feedback = '', awaitCompletion = false } = {}) {
    const { run } = store.getRun(projectId, runId);
    if (activeControllers.has(runId)) {
      throw new HttpError(409, '当前运行正在执行中，请先暂停或等待结束再重试节点。');
    }
    const target = String(nodeId || '').trim();
    const graph = run.workflowGraph || createDefaultWorkflowGraphDraft({ projectId, executionMode: run.executionMode || 'greenfield' });
    if (!graph.nodes.some(n => n.id === target)) {
      throw new HttpError(404, `工作流中不存在节点：${target}`);
    }
    const impact = analyzeChangeImpact(graph, graph, [target]);
    const resetIds = new Set([target, ...impact.affectedDownstreamIds]);

    await persistRun(projectId, runId, r => {
      r.status = 'running';
      r.currentNodeId = target;
      r.controlMetrics = { ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }), retries: (r.controlMetrics?.retries || 0) + 1 };
      for (const id of resetIds) {
        if (r.nodeTraces?.[id]) {
          r.nodeTraces[id].status = 'pending';
        }
      }
    });
    emitSse({
      projectId,
      runId,
      nodeId: target,
      eventType: SSE_EVENT_TYPES.NODE_STATUS,
      data: { status: 'pending', resetDownstream: [...resetIds], message: `重置节点 ${target} 及其下游（共 ${resetIds.size} 节点）准备重试。` },
    });

    if (run.executionMode === 'brownfield') {
      const p = executeBrownfieldStateMachine({ projectId, runId, startFromNodeId: target, humanFeedback: feedback || null });
      if (awaitCompletion) await p;
    } else if (agenticDelivery && typeof agenticDelivery.retryStageNode === 'function') {
      await agenticDelivery.retryStageNode(projectId, runId, { nodeId: target, feedback });
    }
    return store.getRun(projectId, runId).run;
  }

  async function rollbackCheckpoint(projectId, runId, { checkpointId } = {}) {
    const { run } = store.getRun(projectId, runId);
    const cp = store.getCheckpoint(runId, String(checkpointId || '').trim());
    if (!run.worktreePath) {
      throw new HttpError(409, '该运行未关联隔离 Git Worktree，无法执行工作区检查点回滚。');
    }
    const rewound = await rewindToCheckpoint({
      worktreePath: run.worktreePath,
      runId,
      targetCommitSha: cp.gitCommitSha,
    });
    store.recordCheckpoint(runId, {
      ...cp,
      rescueRef: rewound.rescueRef,
    });
    await persistRun(projectId, runId, r => {
      r.controlMetrics = { ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }), rollbacks: (r.controlMetrics?.rollbacks || 0) + 1 };
      r.lastRollback = {
        checkpointId: cp.id,
        rescueRef: rewound.rescueRef,
        restoredCommitSha: rewound.restoredCommitSha,
        at: new Date().toISOString(),
      };
    });
    emitSse({
      projectId,
      runId,
      nodeId: cp.nodeId,
      eventType: SSE_EVENT_TYPES.CHECKPOINT_CREATED,
      data: {
        checkpointId: cp.id,
        gitTag: cp.gitTag,
        rescueRef: rewound.rescueRef,
        restoredCommitSha: rewound.restoredCommitSha,
        message: `已安全回滚到检查点 ${cp.gitTag}，失败现场已保存至 ${rewound.rescueRef}。`,
      },
    });
    return {
      run: store.getRun(projectId, runId).run,
      rescueRef: rewound.rescueRef,
      restoredCommitSha: rewound.restoredCommitSha,
    };
  }

  async function mergeBranch(projectId, runId, { targetBranch = null, expectedHeadCommit = null } = {}) {
    const { run } = store.getRun(projectId, runId);
    if (run.executionMode !== 'brownfield' || !run.targetRepoPath || !run.gitBranch) {
      throw new HttpError(409, '该运行未关联存量仓库候选分支，无法执行合并。');
    }
    if (run.status !== 'completed') {
      throw new HttpError(409, `仅已完成验收的增量运行允许合并分支（当前状态：${run.status}）。`);
    }
    if (run.mergedBranchInfo?.mergeCommitSha) {
      return { run, merge: run.mergedBranchInfo };
    }
    const merge = await mergeWorktreeBranch({
      repoPath: run.targetRepoPath,
      branchName: run.gitBranch,
      targetBranch: targetBranch || null,
      expectedHeadCommit: expectedHeadCommit || null,
    });
    const mergedAt = new Date().toISOString();
    const mergedInfo = { ...merge, mergedAt };
    await persistRun(projectId, runId, r => {
      r.mergedBranchInfo = mergedInfo;
    });
    store.appendAuditEvent?.({
      projectId,
      runId,
      eventType: 'brownfield.branch_merged',
      actor: 'local-owner',
      payload: mergedInfo,
    });
    emitSse({
      projectId,
      runId,
      nodeId: 'release',
      eventType: SSE_EVENT_TYPES.RUN_STATUS,
      data: {
        status: 'completed',
        mergedBranchInfo: mergedInfo,
        message: `候选分支 ${merge.branchName} 已安全合并至 ${merge.targetBranch}（${merge.mergeCommitSha.slice(0, 10)}）。`,
      },
    });
    return {
      run: store.getRun(projectId, runId).run,
      merge: mergedInfo,
    };
  }

  function shutdown() {
    for (const ac of activeControllers.values()) {
      ac.abort(new Error('server_shutdown'));
    }
    activeControllers.clear();
  }

  return {
    getWorkflowDraftState,
    saveWorkflowDraftState,
    lockWorkflowVersion,
    startBrownfieldRun,
    pauseRun,
    resumeRun,
    humanDecision,
    retryNode,
    rollbackCheckpoint,
    mergeBranch,
    shutdown,
  };
}

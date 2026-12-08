import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readWebArchiveEntries } from '../../runtime/web-archive.mjs';
import { getWebShellFiles, validateWebDeliverySources } from '../../runtime/web-delivery.mjs';
import { defaultSandboxExecutable } from '../../runtime/sandbox-platform.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { createAgenticLlm } from '../llm.mjs';
import {
  AGENTIC_WORKFLOW_TEMPLATES,
  createStandardStages,
  normalizeWorkflowTemplate,
  updateStageStatus,
} from '../planning.mjs';
import { createInitialNodeTraces } from '../context.mjs';
import { SSE_EVENT_TYPES } from '../../core/contracts.mjs';
import { GENERATED_DELIVERY_DOC_PATHS, formatArchiveVerificationFailure, verifyAgenticDeliveryArchive } from './archive.mjs';
import { createAgenticPreviewManager } from './preview.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const jsonPretty = value => `${JSON.stringify(value, null, 2)}\n`;

const MAX_PRD_REVISIONS = 3;

const STAGE_MAP = Object.freeze({
  meeting: 'meeting',
  awaiting_prd_approval: 'meeting',
  meeting_ready: 'spec',
  spec: 'spec',
  spec_ready: 'plan',
  planning: 'plan',
  plan_ready: 'plan',
  design_review: 'plan',
  design_review_ready: 'coding',
  coding: 'coding',
  coding_turn: 'coding',
  self_check: 'coding',
  acceptance: 'verification',
  generate_tests: 'verification',
  execute_tests: 'testing',
  independent_review: 'testing',
  attempt_settled: 'testing',
  sealing: 'delivery',
  verifying_archive: 'delivery',
  completed: 'delivery',
});

/**
 * Stateful server service wrapper for server.mjs (engine: 'agentic').
 */
export function createAgenticDeliveryService({
  store,
  dataDir,
  runDelivery,
  agentSettings = null,
  sseBroker = null,
  llmForRole = null,
  executable = defaultSandboxExecutable(),
  useSandbox = Boolean(executable),
  startRuntime = startWebRuntime,
  launchBrowser,
  runTests = null,
  runBrowser = true,
  verifyArchive = true,
  coldStartCheck = Boolean(executable),
  budget,
} = {}) {
  const deliveriesDir = path.join(path.resolve(dataDir), 'agentic-deliveries');
  const scratchWorkDir = path.join(os.tmpdir(), 'taskflow-agentic-work');
  const activeRuns = new Map();
  const inFlightTasks = new Set();
  const pausedRuns = new Set();
  const persistQueues = new Map();
  const previews = createAgenticPreviewManager({ scratchWorkDir, executable, startRuntime });

  const resolveLlm = role => {
    if (llmForRole) return llmForRole(role);
    const config = agentSettings ? agentSettings.resolve(role) : undefined;
    return createAgenticLlm({ config });
  };

  const archivePaths = runId => ({
    dir: path.join(deliveriesDir, runId),
    zip: path.join(deliveriesDir, runId, 'delivery.zip'),
    report: path.join(deliveriesDir, runId, 'report.json'),
    prdCheckpoint: path.join(deliveriesDir, runId, 'prd-checkpoint.json'),
    gateCheckpoint: path.join(deliveriesDir, runId, 'greenfield-gate-checkpoint.json'),
  });

  const appendEvent = (run, { level = 'info', stageId = null, message, time = new Date().toISOString() }) => {
    if (!message) return;
    if (!Array.isArray(run.events)) run.events = [];
    const last = run.events.at(-1);
    if (last && last.stageId === stageId && last.message === message) return;
    run.events.push({
      sequence: run.events.length + 1,
      time,
      level,
      stageId,
      message,
    });
  };

  const applyRunMutation = (projectId, runId, mutate) => {
    const prev = persistQueues.get(runId) ?? Promise.resolve();
    const next = prev.then(async () => {
      try {
        const { project, run } = store.getRun(projectId, runId);
        const now = new Date().toISOString();
        mutate(run, now);
        run.updatedAt = now;
        project.updatedAt = now;
        await store.save(project);
      } catch { /* ignore if project deleted during test cleanup */ }
    });
    persistQueues.set(runId, next.catch(() => {}));
    return next;
  };

  const persistRunState = (projectId, runId, patch, extra = null) => applyRunMutation(projectId, runId, (run, now) => {
    run.status = patch.status === 'completed'
      ? 'completed'
      : patch.status === 'awaiting_prd_approval'
        ? 'awaiting_prd_approval'
        : patch.status === 'awaiting_human'
          ? 'awaiting_human'
          : patch.status === 'failed' || patch.status === 'stopped'
            ? 'failed'
            : 'running';
    run.automaticDelivery = {
      ...(run.automaticDelivery ?? {}),
      engine: 'agentic',
      ...patch,
      updatedAt: now,
    };
    if (typeof extra === 'function') extra(run, now);
  });

  const readVerifiedArchive = async run => {
    const ad = run.automaticDelivery;
    if (!ad || ad.status !== 'completed' || !ad.delivery?.sha256
      || (ad.releaseVerification && ad.releaseVerification.status !== 'checks_passed')) {
      throw Object.assign(new Error('该交付尚未通过完整验收与干净目录复验，不能预览、查清单或导出源码。'), { status: 409 });
    }
    const paths = archivePaths(run.id);
    const info = await lstat(paths.zip).catch(() => null);
    if (!info || !info.isFile()) {
      throw Object.assign(new Error('交付源码包不存在。'), { status: 404 });
    }
    const bytes = await readFile(paths.zip);
    const actualSha = hash(bytes);
    if (actualSha !== ad.delivery.sha256) {
      throw Object.assign(new Error('交付源码包校验和与记录不一致。'), { status: 409 });
    }
    const { archiveHash, entries } = readWebArchiveEntries(bytes);
    if (archiveHash !== ad.delivery.sha256) {
      throw Object.assign(new Error('交付源码包摘要校验失败。'), { status: 409 });
    }
    return { bytes, archiveHash, entries };
  };

  const executeDeliveryTask = ({
    projectId,
    runId,
    requirements,
    workflowTemplate,
    workflowGraph = null,
    approvedGates = [],
    requirePrdApproval = false,
    initialFiles = [],
    iterationFeedback = null,
    parentRunId = null,
    resumeFrom = null,
  }) => {
    const ac = new AbortController();
    const paths = archivePaths(runId);
    const emitSse = (eventType, nodeId, data = {}) => {
      sseBroker?.publish({ projectId, runId, nodeId, eventType, data, actor: 'agentic-delivery' });
    };
    const task = (async () => {
      emitSse(SSE_EVENT_TYPES.RUN_STATUS, 'intake', { status: 'running', workflowTemplate });
      await mkdir(paths.dir, { recursive: true, mode: 0o700 });
      await mkdir(scratchWorkDir, { recursive: true, mode: 0o700 });
      const result = await runDelivery({
        projectId,
        runId,
        requirements,
        workflowTemplate,
        workflowGraph,
        approvedGates,
        requirePrdApproval,
        resumeFrom,
        initialFiles,
        iterationFeedback,
        parentRunId,
        llmForRole: resolveLlm,
        rootDir: scratchWorkDir,
        executable,
        useSandbox,
        startRuntime,
        launchBrowser,
        runTests,
        runBrowser,
        verifyArchive,
        coldStartCheck,
        budget,
        signal: ac.signal,
        isPauseRequested: () => pausedRuns.has(runId),
        onStageSnapshot: async (stageId, snap) => {
          await writeFile(
            paths.gateCheckpoint,
            jsonPretty({
              version: 1,
              projectId,
              runId,
              lastStageId: stageId,
              requirements,
              workflowTemplate,
              workflowGraph,
              approvedGates,
              pendingHumanNodeId: null,
              greenfieldSnapshot: snap.greenfieldSnapshot,
              priorReceipts: snap.priorReceipts ?? [],
              priorDurationMs: snap.priorDurationMs ?? 0,
              priorNodeTraces: snap.priorNodeTraces ?? null,
              priorArtifacts: snap.priorArtifacts ?? [],
              initialFiles,
              iterationFeedback,
              parentRunId,
            }),
            { encoding: 'utf8', mode: 0o600 },
          );
        },
        onCheckpoint: cp => {
          const saved = store.recordCheckpoint?.(runId, cp);
          emitSse(SSE_EVENT_TYPES.CHECKPOINT_CREATED, cp.nodeId, {
            checkpointId: saved?.id,
            gitTag: cp.gitTag,
            gitCommitSha: cp.gitCommitSha,
          });
        },
        onProgress: progress => {
          if (progress.phase === 'awaiting_prd_approval') {
            emitSse(SSE_EVENT_TYPES.RUN_STATUS, 'meeting', { status: 'awaiting_prd_approval', message: 'PRD 待人工确认' });
            return;
          }
          if (progress.phase === 'trace_update') {
            void applyRunMutation(projectId, runId, run => {
              if (progress.nodeTraces) run.nodeTraces = progress.nodeTraces;
              if (Array.isArray(progress.artifacts) && progress.artifacts.length) run.artifacts = progress.artifacts;
            });
            emitSse(SSE_EVENT_TYPES.NODE_LOG, null, { kind: 'trace_update', message: '节点白盒轨迹已更新' });
            return;
          }
          if (progress.phase === 'task_status' && progress.taskStatuses) {
            void applyRunMutation(projectId, runId, run => {
              run.taskStatuses = progress.taskStatuses;
            });
            return;
          }
          emitSse(SSE_EVENT_TYPES.NODE_STATUS, progress.phase || null, {
            status: 'running',
            phase: progress.phase,
            message: progress.message || '',
          });
          const displayPhase = progress.phase === 'meeting_ready'
            ? 'spec'
            : progress.phase === 'spec_ready'
              ? 'planning'
              : progress.phase === 'plan_ready'
                ? (workflowTemplate === 'standard' ? 'design_review' : 'coding')
                : progress.phase === 'design_review_ready'
                  ? 'coding'
                  : progress.phase === 'attempt_settled'
                    ? 'acceptance'
                    : progress.phase;
          const compactProgress = {
            phase: progress.phase,
            workflowTemplate,
            attempt: progress.attempt,
            maxAttempts: progress.maxAttempts,
            turn: progress.turn,
            maxTurns: progress.maxTurns,
            ok: progress.ok,
            testsPassed: progress.testsPassed,
            testsFailed: progress.testsFailed,
            smokeStatus: progress.smokeStatus,
            candidateCommit: progress.candidateCommit,
            message: progress.message,
          };
          void persistRunState(projectId, runId, {
            status: 'running',
            phase: displayPhase,
            progress: compactProgress,
            ...(progress.spec ? { spec: progress.spec } : {}),
            ...(progress.attempts ? { attempts: progress.attempts } : {}),
            ...(progress.usage ? { usage: progress.usage } : {}),
          }, (run, ts) => {
            if (progress.nodeTraces) run.nodeTraces = progress.nodeTraces;
            if (Array.isArray(progress.artifacts) && progress.artifacts.length) run.artifacts = progress.artifacts;
            if (progress.phase === 'meeting') {
              appendEvent(run, {
                level: 'info',
                stageId: 'spec',
                message: progress.message || '多角色需求讨论会议启动（产品 / 架构 / 测试三席并发提案 + 主持人收敛 PRD）。',
                time: ts,
              });
            } else if (progress.phase === 'meeting_ready') {
              appendEvent(run, { level: 'success', stageId: 'spec', message: progress.message || '多角色需求讨论会议收敛完成，已生成会议纪要与 PRD 基线。', time: ts });
            } else if (progress.phase === 'spec') {
              updateStageStatus(run.stages, 'spec', 'running', ts);
              appendEvent(run, { level: 'info', stageId: 'spec', message: iterationFeedback ? '需求分析 Agent 正在合并用户增量意见并更新设计规格。' : '需求分析 Agent 开始生成设计规格（作业1）。', time: ts });
            } else if (progress.phase === 'spec_ready') {
              updateStageStatus(run.stages, 'spec', 'succeeded', ts);
              run.spec = progress.spec;
              run.specRevision = progress.specHash;
              run.specVersion = 1;
              run.approvals = {
                ...(run.approvals ?? {}),
                spec: { revision: progress.specHash, at: ts, feedback: '自动交付按单次授权自动确认设计规格' },
              };
              if (!Array.isArray(run.decisions)) run.decisions = [];
              run.decisions.push({ action: 'approve_spec', revision: progress.specHash, at: ts });
              if (Array.isArray(progress.artifacts)) run.artifacts = progress.artifacts;
              appendEvent(run, {
                level: 'success',
                stageId: 'spec',
                message: `设计规格已生成并自动确认：共 ${progress.spec?.requirements?.length ?? 0} 条需求条款。`,
                time: ts,
              });
            } else if (progress.phase === 'planning') {
              updateStageStatus(run.stages, 'architecture', 'running', ts);
              updateStageStatus(run.stages, 'tasks', 'running', ts);
              appendEvent(run, {
                level: 'info',
                stageId: 'tasks',
                message: workflowTemplate === 'standard'
                  ? 'PM / 架构设计 Agent 开始拆解开发任务并编排 DAG（作业2）。'
                  : '快速工作流：按设计规格生成基础任务编排视图。',
                time: ts,
              });
            } else if (progress.phase === 'plan_ready') {
              updateStageStatus(run.stages, 'architecture', 'succeeded', ts);
              updateStageStatus(run.stages, 'tasks', 'succeeded', ts);
              updateStageStatus(run.stages, 'review', progress.planReview?.passed ? 'succeeded' : 'failed', ts);
              run.tasks = progress.taskPlan?.tasks ?? [];
              run.schedule = progress.schedule ?? progress.taskPlan?.schedule ?? null;
              run.planRevision = progress.taskPlan?.planRevision ?? null;
              run.planVersion = 1;
              run.engineeringPlan = progress.taskPlan?.architecture ?? null;
              run.review = progress.planReview ?? null;
              run.approvals = {
                ...(run.approvals ?? {}),
                plan: {
                  revision: run.planRevision,
                  specRevision: run.specRevision,
                  at: ts,
                  feedback: '自动交付核对 DAG 无环且覆盖全部需求后自动确认计划',
                },
              };
              if (!Array.isArray(run.decisions)) run.decisions = [];
              run.decisions.push({ action: 'approve_plan', revision: run.planRevision, at: ts });
              if (Array.isArray(progress.artifacts)) run.artifacts = progress.artifacts;
              appendEvent(run, {
                level: 'success',
                stageId: 'tasks',
                message: `PM 任务拆解与编排完成：共 ${run.tasks.length} 项任务（来源：${progress.taskPlan?.source === 'model' ? 'PM Agent 模型' : '基础规则'}），覆盖全部需求。`,
                time: ts,
              });
              appendEvent(run, {
                level: progress.planReview?.passed ? 'success' : 'warn',
                stageId: 'review',
                message: progress.planReview?.summary || '计划核对完成。',
                time: ts,
              });
            } else if (progress.phase === 'design_review') {
              appendEvent(run, { level: 'info', stageId: 'review', message: progress.message || '前置设计评审启动（Checklist + 测试计划左移 + RMMM 风险登记册）。', time: ts });
            } else if (progress.phase === 'design_review_ready') {
              if (progress.taskPlan?.tasks) {
                run.tasks = progress.taskPlan.tasks;
                run.schedule = progress.schedule ?? progress.taskPlan.schedule ?? run.schedule;
                run.planRevision = progress.taskPlan.planRevision;
              }
              appendEvent(run, { level: 'success', stageId: 'review', message: progress.message || '前置设计评审完成，准予进入编码阶段。', time: ts });
            } else if (progress.phase === 'coding') {
              updateStageStatus(run.stages, 'export', 'running', ts);
              appendEvent(run, {
                level: 'info',
                stageId: 'export',
                message: `第 ${progress.attempt ?? 1}/${progress.maxAttempts ?? 3} 轮受控工具循环编码启动${iterationFeedback && (progress.attempt ?? 1) === 1 ? '（基于上一版交付源码增量修改）' : ''}。`,
                time: ts,
              });
            } else if (progress.phase === 'self_check') {
              appendEvent(run, {
                level: progress.ok ? 'success' : 'warn',
                stageId: 'export',
                message: `编码自检${progress.ok ? '通过' : '未通过'}：单测 ${progress.testsPassed ?? 0} 通过 / ${progress.testsFailed ?? 0} 失败，前端冒烟 HTTP ${progress.smokeStatus ?? '—'}。`,
                time: ts,
              });
            } else if (progress.phase === 'acceptance') {
              appendEvent(run, {
                level: 'info',
                stageId: 'export',
                message: `候选提交 ${String(progress.candidateCommit || '').slice(0, 8)} 已固定，启动独立脚本验收与代码审查。`,
                time: ts,
              });
            } else if (progress.phase === 'attempt_settled' && progress.attemptRecord) {
              const rec = progress.attemptRecord;
              appendEvent(run, {
                level: rec.routing === 'accepted' ? 'success' : 'warn',
                stageId: 'export',
                message: `第 ${progress.attempt ?? 1} 轮独立验收结算（${rec.routing}）：HTTP ${rec.http?.passed ?? 0}/${(rec.http?.passed ?? 0) + (rec.http?.failed ?? 0)}，Edge ${rec.browser?.passed ?? 0}/${(rec.browser?.passed ?? 0) + (rec.browser?.failed ?? 0)}，代码审查阻塞 ${rec.review?.openBlockingIssues ?? 0} 项。`,
                time: ts,
              });
            } else if (progress.phase === 'verifying_archive') {
              appendEvent(run, {
                level: 'info',
                stageId: 'export',
                message: '正在干净目录解包复验交付 ZIP（npm start + 独立 HTTP/Edge 脚本）。',
                time: ts,
              });
            }
          });
        },
      });

      if (result.zipBytes && result.delivery?.sha256 && (result.status === 'completed' || result.phase === 'verifying_archive')) {
        await writeFile(paths.zip, result.zipBytes);
      }
      const { zipBytes: _omit, ...storable } = result;
      await writeFile(paths.report, jsonPretty(storable), 'utf8');

      const finalStatus = ac.signal.aborted && !['completed', 'awaiting_prd_approval'].includes(result.status)
        ? 'stopped'
        : result.status;

      if (finalStatus === 'awaiting_prd_approval') {
        const meetingRound = result.meeting?.round ?? 1;
        await writeFile(
          paths.prdCheckpoint,
          jsonPretty({
            version: 1,
            savedAt: new Date().toISOString(),
            requirements,
            workflowTemplate,
            initialFiles,
            iterationFeedback,
            parentRunId,
            meetingResult: {
              round: meetingRound,
              prd: result.meeting?.prd ?? null,
              prdHash: result.meeting?.prdHash ?? null,
              seatOutputs: result.meeting?.seats ?? [],
              minutesMarkdown: result.meeting?.minutesMarkdown ?? '',
              prdMarkdown: result.meeting?.prdMarkdown ?? '',
            },
            priorReceipts: result.receipts ?? [],
            priorDurationMs: result.durationMs ?? 0,
            priorNodeTraces: result.nodeTraces ?? null,
            priorArtifacts: result.artifacts ?? [],
          }),
          'utf8',
        );
        activeRuns.delete(runId);
        await persistRunState(projectId, runId, {
          status: 'awaiting_prd_approval',
          workflowTemplate,
          requirePrdApproval: true,
          phase: 'awaiting_prd_approval',
          progress: {
            phase: 'awaiting_prd_approval',
            workflowTemplate,
            message: `第 ${meetingRound} 轮多角色需求会议已收敛 PRD 基线，等待人工确认或提出修订意见。`,
          },
          meeting: result.meeting
            ? {
              round: meetingRound,
              prd: result.meeting.prd,
              prdHash: result.meeting.prdHash,
            }
            : null,
          usage: result.usage,
          durationMs: result.durationMs,
          error: null,
        }, (run, ts) => {
          if (result.nodeTraces) run.nodeTraces = result.nodeTraces;
          if (Array.isArray(result.artifacts) && result.artifacts.length) run.artifacts = result.artifacts;
          const prevApproval = run.automaticDelivery?.prdApproval ?? {};
          const nextApproval = {
            required: true,
            status: 'pending',
            round: meetingRound,
            revisionCount: Math.max(0, Number(prevApproval.revisionCount ?? (meetingRound - 1))),
            maxRevisions: MAX_PRD_REVISIONS,
            prdHash: result.meeting?.prdHash ?? null,
            approvedAt: null,
            approvedBy: null,
            note: null,
            history: Array.isArray(prevApproval.history) ? prevApproval.history : [],
          };
          run.automaticDelivery.prdApproval = nextApproval;
          run.prdApproval = nextApproval;
          appendEvent(run, {
            level: 'info',
            stageId: 'spec',
            message: `第 ${meetingRound} 轮需求会议收敛 PRD（SHA-256 ${String(result.meeting?.prdHash || '').slice(0, 12)}），暂停等待人工确认。`,
            time: ts,
          });
        });
        return;
      }

      if (result.status === 'paused') {
        pausedRuns.delete(runId);
        await writeFile(
          paths.gateCheckpoint,
          jsonPretty({
            version: 1,
            projectId,
            runId,
            lastStageId: result.currentNodeId || result.phase || null,
            requirements,
            workflowTemplate,
            workflowGraph,
            approvedGates,
            pendingHumanNodeId: null,
            greenfieldSnapshot: result.greenfieldSnapshot,
            priorReceipts: result.receipts ?? [],
            priorDurationMs: result.durationMs ?? 0,
            priorNodeTraces: result.nodeTraces ?? null,
            priorArtifacts: result.artifacts ?? [],
            initialFiles,
            iterationFeedback,
            parentRunId,
          }),
          { encoding: 'utf8', mode: 0o600 },
        );
        activeRuns.delete(runId);
        await persistRunState(projectId, runId, {
          status: 'paused',
          phase: result.phase || 'paused',
          usage: result.usage,
          durationMs: result.durationMs,
          error: null,
        }, (run, ts) => {
          run.status = 'paused';
          run.currentNodeId = result.currentNodeId || result.phase || null;
          if (result.nodeTraces) run.nodeTraces = result.nodeTraces;
          if (Array.isArray(result.artifacts) && result.artifacts.length) run.artifacts = result.artifacts;
          appendEvent(run, { level: 'warn', stageId: run.currentNodeId || 'spec', message: '已在安全检查点暂停并保存断点，可随时恢复继续。', time: ts });
        });
        emitSse(SSE_EVENT_TYPES.RUN_STATUS, result.currentNodeId || null, {
          status: 'paused',
          message: '已在阶段检查点安全暂停，可随时恢复执行。',
        });
        return;
      }

      if (result.status === 'awaiting_human' && result.pendingHumanNodeId) {
        await writeFile(
          paths.gateCheckpoint,
          jsonPretty({
            version: 1,
            projectId,
            runId,
            requirements,
            workflowTemplate,
            workflowGraph,
            approvedGates,
            pendingHumanNodeId: result.pendingHumanNodeId,
            greenfieldSnapshot: result.greenfieldSnapshot,
            priorReceipts: result.receipts ?? [],
            priorDurationMs: result.durationMs ?? 0,
            priorNodeTraces: result.nodeTraces ?? null,
            priorArtifacts: result.artifacts ?? [],
            initialFiles,
            iterationFeedback,
            parentRunId,
          }),
          { encoding: 'utf8', mode: 0o600 },
        );
        activeRuns.delete(runId);
        await persistRunState(projectId, runId, {
          status: 'awaiting_human',
          workflowTemplate,
          phase: 'awaiting_human',
          usage: result.usage,
          durationMs: result.durationMs,
          error: null,
        }, (run, ts) => {
          run.pendingHumanNodeId = result.pendingHumanNodeId;
          if (result.nodeTraces) run.nodeTraces = result.nodeTraces;
          if (Array.isArray(result.artifacts) && result.artifacts.length) run.artifacts = result.artifacts;
          if (result.spec) run.spec = result.spec;
          if (result.taskPlan?.tasks) {
            run.tasks = result.taskPlan.tasks;
            run.schedule = result.schedule ?? result.taskPlan.schedule ?? null;
          }
          if (result.designReview) run.designReview = result.designReview;
          appendEvent(run, {
            level: 'info',
            stageId: result.pendingHumanNodeId,
            message: `自定义人工门禁：节点 ${result.pendingHumanNodeId} 已完成，等待人工拍板继续或修订。`,
            time: ts,
          });
        });
        emitSse(SSE_EVENT_TYPES.RUN_STATUS, result.pendingHumanNodeId, {
          status: 'awaiting_human',
          pendingNodeId: result.pendingHumanNodeId,
          message: `节点 ${result.pendingHumanNodeId} 等待人工审批确认`,
        });
        return;
      }

      activeRuns.delete(runId);
      await persistRunState(projectId, runId, {
        status: finalStatus,
        workflowTemplate,
        phase: result.phase,
        spec: result.spec,
        attempts: result.attempts,
        usage: result.usage,
        delivery: result.delivery,
        releaseVerification: result.releaseVerification,
        durationMs: result.durationMs,
        error: result.error,
      }, (run, ts) => {
        if (result.spec) {
          run.spec = result.spec;
          if (result.specHash) run.specRevision = result.specHash;
        }
        if (result.taskPlan?.tasks) {
          run.tasks = result.taskPlan.tasks;
          run.schedule = result.schedule ?? result.taskPlan.schedule ?? null;
          run.planRevision = result.taskPlan.planRevision;
          run.engineeringPlan = result.taskPlan.architecture;
        }
        if (result.planReview) run.review = result.planReview;
        if (result.designReview) run.designReview = result.designReview;
        if (result.rtm) run.rtm = result.rtm;
        if (result.integrationReport) run.integrationReport = result.integrationReport;
        if (result.psp) run.psp = result.psp;
        if (result.taskStatuses && Object.keys(result.taskStatuses).length) run.taskStatuses = result.taskStatuses;
        if (Array.isArray(result.layerCommits) && result.layerCommits.length) run.layerCommits = result.layerCommits;
        if (result.nodeTraces) run.nodeTraces = result.nodeTraces;
        if (Array.isArray(result.artifacts) && result.artifacts.length) run.artifacts = result.artifacts;
        if (finalStatus === 'completed') {
          updateStageStatus(run.stages, 'spec', 'succeeded', ts);
          updateStageStatus(run.stages, 'architecture', 'succeeded', ts);
          updateStageStatus(run.stages, 'tasks', 'succeeded', ts);
          updateStageStatus(run.stages, 'review', 'succeeded', ts);
          updateStageStatus(run.stages, 'export', 'succeeded', ts);
          appendEvent(run, {
            level: 'success',
            stageId: 'export',
            message: `交付完成并已封存 ZIP（共 ${result.usage?.calls ?? 0} 次模型调用，耗时 ${((result.durationMs ?? 0) / 1000).toFixed(1)} 秒）。`,
            time: ts,
          });
        } else {
          const failedStage = result.phase === 'spec' ? 'spec'
            : result.phase === 'planning' ? 'tasks' : 'export';
          updateStageStatus(run.stages, failedStage, 'failed', ts, result.error);
          appendEvent(run, {
            level: 'error',
            stageId: failedStage,
            message: finalStatus === 'stopped' ? '用户已停止自动交付。' : (result.error || '自动交付未通过。'),
            time: ts,
          });
        }
      });
    })().catch(async cause => {
      await persistRunState(projectId, runId, {
        status: 'failed',
        phase: 'error',
        error: cause?.message ?? 'Agentic delivery crashed.',
      }, (run, ts) => {
        updateStageStatus(run.stages, 'export', 'failed', ts, cause?.message);
        appendEvent(run, { level: 'error', stageId: 'export', message: cause?.message ?? 'Agentic delivery crashed.', time: ts });
      });
    }).finally(() => {
      activeRuns.delete(runId);
      persistQueues.delete(runId);
      inFlightTasks.delete(task);
    });

    inFlightTasks.add(task);
    activeRuns.set(runId, { controller: ac, promise: task, projectId });
  };

  const launchAgenticRun = async ({
    projectId,
    requirements,
    workflowTemplate,
    workflowGraph = null,
    workflowVersionId = null,
    workflowVersionTag = null,
    requirePrdApproval = false,
    expectedSourceRevision,
    expectedSourceGeneration,
    initialFiles = [],
    iterationFeedback = null,
    parentRunId = null,
  }) => {
    const templateMeta = AGENTIC_WORKFLOW_TEMPLATES[workflowTemplate];
    const prdGate = Boolean(requirePrdApproval);
    const project = store.get(projectId);
    const runId = randomUUID();
    const now = new Date().toISOString();
    const stages = createStandardStages(now);
    updateStageStatus(stages, 'spec', 'running', now);
    const initialApproval = prdGate
      ? {
        required: true,
        status: 'pending',
        round: 1,
        revisionCount: 0,
        maxRevisions: MAX_PRD_REVISIONS,
        prdHash: null,
        approvedAt: null,
        approvedBy: null,
        note: null,
        history: [],
      }
      : null;
    const initialRun = {
      id: runId,
      projectId,
      mode: 'model',
      workflowVersion: 2,
      workflowTemplate,
      ...(workflowVersionId ? { workflowVersionId } : {}),
      ...(workflowVersionTag ? { workflowVersionTag } : {}),
      ...(workflowGraph ? { workflowGraph } : {}),
      requirePrdApproval: prdGate,
      dependencyExecution: true,
      status: 'running',
      sourceRevision: expectedSourceRevision ?? project.currentSourceRevision ?? hash(requirements),
      sourceGeneration: Number.isSafeInteger(expectedSourceGeneration)
        ? expectedSourceGeneration
        : (project.sourceGeneration ?? 0),
      ...(parentRunId ? { parentRunId } : {}),
      ...(iterationFeedback ? { iterationFeedback } : {}),
      createdAt: now,
      updatedAt: now,
      stages,
      nodeTraces: createInitialNodeTraces(now),
      artifacts: [],
      tasks: [],
      decisions: [],
      events: [
        {
          sequence: 1,
          time: now,
          level: 'info',
          stageId: 'intake',
          message: iterationFeedback
            ? `已启动「${templateMeta.label}」增量修改迭代（基于运行 ${String(parentRunId || '').slice(0, 8)}）：${iterationFeedback.slice(0, 120)}`
            : `已启动「${templateMeta.label}」${prdGate ? '（已开启 PRD 人工确认门禁）' : ''}，绑定当前需求快照。`,
        },
      ],
      approvals: { prd: null, spec: null, plan: null },
      ...(initialApproval ? { prdApproval: initialApproval } : {}),
      automaticDelivery: {
        engine: 'agentic',
        workflowTemplate,
        requirePrdApproval: prdGate,
        ...(initialApproval ? { prdApproval: initialApproval } : {}),
        ...(parentRunId ? { parentRunId } : {}),
        ...(iterationFeedback ? { iterationFeedback } : {}),
        status: 'running',
        phase: prdGate || workflowTemplate === 'standard' ? 'meeting' : 'spec',
        progress: {
          phase: prdGate || workflowTemplate === 'standard' ? 'meeting' : 'spec',
          workflowTemplate,
          message: iterationFeedback ? '正在结合用户修改意见更新需求与设计规格…' : '正在启动需求评审与设计规格阶段…',
        },
        attempts: [],
        usage: { calls: 0, inputTokens: 0, outputTokens: 0, unknownUsageCalls: 0, totalDurationMs: 0, byRole: {} },
        delivery: null,
        releaseVerification: null,
        error: null,
        startedAt: now,
        updatedAt: now,
      },
    };
    project.runs.push(initialRun);
    project.updatedAt = now;
    await store.save(project);

    executeDeliveryTask({
      projectId,
      runId,
      requirements,
      workflowTemplate,
      workflowGraph,
      requirePrdApproval: prdGate,
      initialFiles,
      iterationFeedback,
      parentRunId,
    });
    return store.getRun(projectId, runId).run;
  };

  return {
    async init() {
      for (const project of store.projects.values()) {
        let changed = false;
        for (const run of project.runs) {
          if (run.automaticDelivery?.engine !== 'agentic') continue;
          if (['running', 'stopping'].includes(run.automaticDelivery.status)) {
            const now = new Date().toISOString();
            run.status = 'failed';
            run.updatedAt = now;
            run.automaticDelivery.status = 'interrupted';
            run.automaticDelivery.phase = 'interrupted';
            run.automaticDelivery.error = '上次运行因服务重启中断。';
            run.automaticDelivery.updatedAt = now;
            appendEvent(run, { level: 'warn', stageId: 'export', message: '服务重启，当前自动交付已标记为中断。', time: now });
            project.updatedAt = now;
            changed = true;
          }
        }
        if (changed) await store.save(project);
      }
    },

    readiness() {
      const configured = (() => {
        try { resolveLlm('coding'); return true; } catch { return false; }
      })();
      return {
        engine: 'agentic',
        ready: configured && (!useSandbox || Boolean(executable)),
        modelConfigured: configured,
        sandboxConfigured: Boolean(executable),
        budget,
        workflowTemplates: Object.values(AGENTIC_WORKFLOW_TEMPLATES),
      };
    },

    async start(projectId, input = {}, _subject = null) {
      const automatic = input?.automaticDelivery;
      if (!automatic || typeof automatic !== 'object' || automatic.modelUsageConfirmed !== true) {
        throw Object.assign(new Error('启动自动交付需要明确确认模型调用授权（modelUsageConfirmed: true）。'), { status: 400 });
      }
      const workflowTemplate = normalizeWorkflowTemplate(automatic.workflowTemplate);
      const project = store.get(projectId);
      const rawSource = project.source?.content ?? project.source?.text;
      const requirements = typeof rawSource === 'string' && rawSource.trim()
        ? rawSource
        : '';
      if (!requirements) {
        throw Object.assign(new Error('项目缺少需求正文，无法启动自动交付。'), { status: 400 });
      }
      return launchAgenticRun({
        projectId,
        requirements,
        workflowTemplate,
        workflowGraph: input.workflowGraph ?? null,
        workflowVersionId: input.workflowVersionId ?? null,
        workflowVersionTag: input.workflowVersionTag ?? null,
        requirePrdApproval: Boolean(automatic.requirePrdApproval ?? input.requirePrdApproval),
        expectedSourceRevision: input.expectedSourceRevision,
        expectedSourceGeneration: input.expectedSourceGeneration,
      });
    },

    async approveNodeGate(projectId, runId, { nodeId, action, feedback = '' } = {}, subject = null) {
      const { run } = store.getRun(projectId, runId);
      if (run.status !== 'awaiting_human' || activeRuns.has(runId)) {
        throw Object.assign(new Error('当前绿地运行不处于自定义节点人工等待状态。'), { status: 409 });
      }
      const paths = archivePaths(runId);
      let cp = null;
      try { cp = JSON.parse(await readFile(paths.gateCheckpoint, 'utf8')); } catch { cp = null; }
      if (!cp) throw Object.assign(new Error('未找到该节点的检查点快照，无法恢复。'), { status: 409 });

      const targetNode = String(nodeId || cp.pendingHumanNodeId || run.pendingHumanNodeId || '');
      if (action === 'reject') {
        await persistRunState(projectId, runId, { status: 'stopped', phase: 'stopped', error: null }, (r, ts) => {
          r.pendingHumanNodeId = null;
          appendEvent(r, { level: 'warn', stageId: targetNode, message: `人工驳回节点 ${targetNode}，已停止运行。`, time: ts });
        });
        return store.getRun(projectId, runId).run;
      }

      const nextApproved = action === 'approve'
        ? [...new Set([...(cp.approvedGates || []), targetNode])]
        : (cp.approvedGates || []).filter(id => id !== targetNode);
      const nextSnapshot = structuredClone(cp.greenfieldSnapshot || {});
      if (action === 'revise') {
        if (targetNode === 'spec') { nextSnapshot.specResult = null; nextSnapshot.taskPlan = null; nextSnapshot.designReview = null; }
        else if (targetNode === 'planning') { nextSnapshot.taskPlan = null; nextSnapshot.designReview = null; }
        else if (targetNode === 'design_review') { nextSnapshot.designReview = null; }
      }
      const nextRequirements = action === 'revise' && feedback.trim()
        ? `${cp.requirements}\n\n## 人工审阅修订意见（节点 ${targetNode}）\n${feedback.trim()}`
        : cp.requirements;

      await persistRunState(projectId, runId, { status: 'running', phase: targetNode, error: null }, (r, ts) => {
        r.pendingHumanNodeId = null;
        appendEvent(r, {
          level: 'info',
          stageId: targetNode,
          message: action === 'approve'
            ? `${subject?.displayName || '负责人'} 批准节点 ${targetNode}，继续执行后续阶段。`
            : `${subject?.displayName || '负责人'} 提交修订意见，重新执行节点 ${targetNode}。`,
          time: ts,
        });
      });

      executeDeliveryTask({
        projectId,
        runId,
        requirements: nextRequirements,
        workflowTemplate: cp.workflowTemplate,
        workflowGraph: cp.workflowGraph,
        approvedGates: nextApproved,
        requirePrdApproval: false,
        initialFiles: cp.initialFiles || [],
        iterationFeedback: cp.iterationFeedback || null,
        parentRunId: cp.parentRunId || null,
        resumeFrom: {
          mode: 'resume_greenfield_gate',
          greenfieldSnapshot: nextSnapshot,
          priorReceipts: cp.priorReceipts || [],
          priorDurationMs: cp.priorDurationMs || 0,
          priorNodeTraces: cp.priorNodeTraces || null,
          priorArtifacts: cp.priorArtifacts || [],
        },
      });
      return store.getRun(projectId, runId).run;
    },

    requestPause(_projectId, runId) {
      pausedRuns.add(runId);
      return true;
    },

    async resumeFromCheckpoint(projectId, runId) {
      const { run } = store.getRun(projectId, runId);
      if (activeRuns.has(runId)) {
        throw Object.assign(new Error('该运行当前仍在执行中。'), { status: 409 });
      }
      pausedRuns.delete(runId);
      const paths = archivePaths(runId);
      let cp = null;
      try { cp = JSON.parse(await readFile(paths.gateCheckpoint, 'utf8')); } catch { cp = null; }
      if (!cp) {
        throw Object.assign(new Error('未找到可恢复的阶段检查点快照（greenfield-gate-checkpoint.json）。'), { status: 409 });
      }
      await persistRunState(projectId, runId, {
        status: 'running',
        phase: cp.lastStageId || run.currentNodeId || 'spec',
        error: null,
      }, (r, ts) => {
        r.status = 'running';
        appendEvent(r, { level: 'info', stageId: cp.lastStageId || 'spec', message: '已从保存的阶段检查点恢复执行。', time: ts });
      });
      executeDeliveryTask({
        projectId,
        runId,
        requirements: cp.requirements,
        workflowTemplate: cp.workflowTemplate,
        workflowGraph: cp.workflowGraph,
        approvedGates: cp.approvedGates || [],
        requirePrdApproval: false,
        initialFiles: cp.initialFiles || [],
        iterationFeedback: cp.iterationFeedback || null,
        parentRunId: cp.parentRunId || null,
        resumeFrom: {
          mode: 'resume_greenfield_gate',
          greenfieldSnapshot: cp.greenfieldSnapshot || {},
          priorReceipts: cp.priorReceipts || [],
          priorDurationMs: cp.priorDurationMs || 0,
          priorNodeTraces: cp.priorNodeTraces || null,
          priorArtifacts: cp.priorArtifacts || [],
        },
      });
      return store.getRun(projectId, runId).run;
    },

    async retryStageNode(projectId, runId, { nodeId, feedback = '' } = {}) {
      if (activeRuns.has(runId)) {
        throw Object.assign(new Error('当前运行正在执行中，请先暂停或等待结束再重试节点。'), { status: 409 });
      }
      const target = String(nodeId || '').trim();
      const paths = archivePaths(runId);
      let cp = null;
      try { cp = JSON.parse(await readFile(paths.gateCheckpoint, 'utf8')); } catch { cp = null; }
      if (!cp) {
        throw Object.assign(new Error('该运行尚无阶段检查点快照，无法从指定节点重试。'), { status: 409 });
      }
      const nextSnapshot = structuredClone(cp.greenfieldSnapshot || {});
      if (target === 'meeting') {
        nextSnapshot.meetingResult = null;
        nextSnapshot.specResult = null;
        nextSnapshot.taskPlan = null;
        nextSnapshot.designReview = null;
      } else if (target === 'spec') {
        nextSnapshot.specResult = null;
        nextSnapshot.taskPlan = null;
        nextSnapshot.designReview = null;
      } else if (target === 'planning') {
        nextSnapshot.taskPlan = null;
        nextSnapshot.designReview = null;
      } else if (target === 'design_review') {
        nextSnapshot.designReview = null;
      }
      const nextRequirements = feedback && String(feedback).trim()
        ? `${cp.requirements}\n\n## 单节点重试补充说明（${target}）\n${String(feedback).trim()}`
        : cp.requirements;
      pausedRuns.delete(runId);
      executeDeliveryTask({
        projectId,
        runId,
        requirements: nextRequirements,
        workflowTemplate: cp.workflowTemplate,
        workflowGraph: cp.workflowGraph,
        approvedGates: (cp.approvedGates || []).filter(id => id !== target),
        requirePrdApproval: false,
        initialFiles: cp.initialFiles || [],
        iterationFeedback: cp.iterationFeedback || null,
        parentRunId: cp.parentRunId || null,
        resumeFrom: {
          mode: 'resume_greenfield_gate',
          greenfieldSnapshot: nextSnapshot,
          priorReceipts: cp.priorReceipts || [],
          priorDurationMs: cp.priorDurationMs || 0,
          priorNodeTraces: cp.priorNodeTraces || null,
          priorArtifacts: cp.priorArtifacts || [],
        },
      });
      return store.getRun(projectId, runId).run;
    },

    async approvePrd(projectId, runId, input = {}, subject = null) {
      const { project, run } = store.getRun(projectId, runId);
      const ad = run.automaticDelivery;
      if (!ad || ad.engine !== 'agentic' || ad.status !== 'awaiting_prd_approval' || activeRuns.has(runId)) {
        throw Object.assign(new Error('当前运行不处于等待人工确认 PRD 的状态，无法执行审批或修订。'), { status: 409 });
      }
      const action = typeof input?.action === 'string' ? input.action.trim() : '';
      if (action !== 'approve' && action !== 'revise') {
        throw Object.assign(new Error('action 必须为 approve（批准）或 revise（提交修订意见）。'), { status: 400 });
      }

      const paths = archivePaths(runId);
      let checkpoint = null;
      try {
        checkpoint = JSON.parse(await readFile(paths.prdCheckpoint, 'utf8'));
      } catch {
        checkpoint = null;
      }

      const rawSource = project.source?.content ?? project.source?.text ?? '';
      const requirements = typeof checkpoint?.requirements === 'string' && checkpoint.requirements.trim()
        ? checkpoint.requirements
        : String(rawSource).trim();
      if (!requirements) {
        throw Object.assign(new Error('缺少原始需求基线，无法继续执行。'), { status: 409 });
      }

      const workflowTemplate = normalizeWorkflowTemplate(checkpoint?.workflowTemplate ?? ad.workflowTemplate ?? run.workflowTemplate);
      const prevApproval = ad.prdApproval ?? run.prdApproval ?? {};
      const currentRound = Math.max(1, Number(prevApproval.round ?? checkpoint?.meetingResult?.round ?? ad.meeting?.round ?? 1));
      const revisionCount = Math.max(0, Number(prevApproval.revisionCount ?? (currentRound - 1)));
      const currentPrdHash = prevApproval.prdHash ?? checkpoint?.meetingResult?.prdHash ?? ad.meeting?.prdHash ?? null;
      const actor = subject?.displayName || subject?.name || subject?.id || 'Product Owner';
      const now = new Date().toISOString();
      const history = Array.isArray(prevApproval.history) ? [...prevApproval.history] : [];

      const meetingResult = checkpoint?.meetingResult?.prd
        ? checkpoint.meetingResult
        : {
          round: currentRound,
          prd: ad.meeting?.prd ?? null,
          prdHash: currentPrdHash,
          seatOutputs: [],
          minutesMarkdown: (run.artifacts || []).find(a => a.name === 'meeting-minutes.md')?.content ?? '',
          prdMarkdown: (run.artifacts || []).find(a => a.name === 'prd.md')?.content ?? '',
        };
      if (!meetingResult.prd) {
        throw Object.assign(new Error('未找到当前轮次的 PRD 基线快照，无法继续。'), { status: 409 });
      }

      const priorReceipts = Array.isArray(checkpoint?.priorReceipts) ? checkpoint.priorReceipts : [];
      const priorDurationMs = Number.isFinite(checkpoint?.priorDurationMs) ? checkpoint.priorDurationMs : (ad.durationMs ?? 0);
      const priorNodeTraces = checkpoint?.priorNodeTraces ?? run.nodeTraces ?? null;
      const priorArtifacts = Array.isArray(checkpoint?.priorArtifacts) && checkpoint.priorArtifacts.length
        ? checkpoint.priorArtifacts
        : (run.artifacts ?? []);
      const initialFiles = Array.isArray(checkpoint?.initialFiles) ? checkpoint.initialFiles : [];
      const iterationFeedback = checkpoint?.iterationFeedback ?? ad.iterationFeedback ?? null;
      const parentRunId = checkpoint?.parentRunId ?? ad.parentRunId ?? null;

      if (action === 'revise') {
        const feedback = typeof input?.feedback === 'string' ? input.feedback.trim() : '';
        if (!feedback || feedback.length > 4000) {
          throw Object.assign(new Error('请填写 1 至 4000 字的 PRD 修订意见后再提交。'), { status: 400 });
        }
        if (revisionCount >= MAX_PRD_REVISIONS) {
          throw Object.assign(new Error(`PRD 人工修订已达上限（${MAX_PRD_REVISIONS} 轮），请批准当前基线或新建运行调整原始需求。`), { status: 409 });
        }
        const nextRound = currentRound + 1;
        const nextRevisionCount = revisionCount + 1;
        history.push({
          round: currentRound,
          action: 'revise',
          feedback,
          prdHash: currentPrdHash,
          at: now,
          actor,
        });
        const nextApproval = {
          required: true,
          status: 'revising',
          round: nextRound,
          revisionCount: nextRevisionCount,
          maxRevisions: MAX_PRD_REVISIONS,
          prdHash: currentPrdHash,
          approvedAt: null,
          approvedBy: null,
          note: null,
          history,
        };
        await persistRunState(projectId, runId, {
          status: 'running',
          phase: 'meeting',
          requirePrdApproval: true,
          prdApproval: nextApproval,
          progress: {
            phase: 'meeting',
            workflowTemplate,
            message: `已收到人工修订意见，正在启动第 ${nextRound} 轮多角色需求讨论会…`,
          },
          error: null,
        }, (targetRun, ts) => {
          targetRun.prdApproval = nextApproval;
          if (!Array.isArray(targetRun.decisions)) targetRun.decisions = [];
          targetRun.decisions.push({ action: 'revise_prd', round: currentRound, revision: currentPrdHash, feedback, actor, at: ts });
          appendEvent(targetRun, {
            level: 'info',
            stageId: 'spec',
            message: `${actor} 提交第 ${nextRevisionCount}/${MAX_PRD_REVISIONS} 轮 PRD 修订意见，重开需求讨论会：${feedback.slice(0, 120)}`,
            time: ts,
          });
        });

        executeDeliveryTask({
          projectId,
          runId,
          requirements,
          workflowTemplate,
          requirePrdApproval: true,
          initialFiles,
          iterationFeedback,
          parentRunId,
          resumeFrom: {
            mode: 'revise_meeting',
            round: nextRound,
            revisionFeedback: feedback,
            previousPrd: meetingResult.prd,
            priorReceipts,
            priorDurationMs,
            priorNodeTraces,
            priorArtifacts,
          },
        });
        const updated = store.getRun(projectId, runId);
        return {
          run: updated.run,
          automaticDelivery: await this.status(updated.project, updated.run),
        };
      }

      // action === 'approve'
      const expectedPrdHash = typeof input?.expectedPrdHash === 'string' && input.expectedPrdHash.trim()
        ? input.expectedPrdHash.trim()
        : null;
      if (expectedPrdHash && currentPrdHash && expectedPrdHash !== currentPrdHash) {
        throw Object.assign(new Error('PRD 基线版本已变化，请刷新页面核对最新 PRD 后再批准。'), { status: 409 });
      }
      const note = typeof input?.note === 'string' ? input.note.trim().slice(0, 1000) : '';
      history.push({
        round: currentRound,
        action: 'approve',
        note: note || null,
        prdHash: currentPrdHash,
        at: now,
        actor,
      });
      const approvalRecord = {
        revision: currentPrdHash,
        round: currentRound,
        approvedAt: now,
        approvedBy: actor,
        note: note || null,
      };
      const nextApproval = {
        required: true,
        status: 'approved',
        round: currentRound,
        revisionCount,
        maxRevisions: MAX_PRD_REVISIONS,
        prdHash: currentPrdHash,
        approvedAt: now,
        approvedBy: actor,
        note: note || null,
        history,
      };
      await persistRunState(projectId, runId, {
        status: 'running',
        phase: 'spec',
        requirePrdApproval: true,
        prdApproval: nextApproval,
        progress: {
          phase: 'spec',
          workflowTemplate,
          message: 'PRD 已获人工批准，正在进入设计规格阶段…',
        },
        error: null,
      }, (targetRun, ts) => {
        targetRun.prdApproval = nextApproval;
        targetRun.approvals = {
          ...(targetRun.approvals ?? {}),
          prd: approvalRecord,
        };
        if (!Array.isArray(targetRun.decisions)) targetRun.decisions = [];
        targetRun.decisions.push({
          action: 'approve_prd',
          round: currentRound,
          revision: currentPrdHash,
          ...(note ? { note } : {}),
          actor,
          at: ts,
        });
        appendEvent(targetRun, {
          level: 'success',
          stageId: 'spec',
          message: `${actor} 已批准第 ${currentRound} 轮 PRD 基线（SHA-256 ${String(currentPrdHash || '').slice(0, 12)}）${note ? `，备注：${note}` : ''}，继续进入设计规格阶段。`,
          time: ts,
        });
      });

      executeDeliveryTask({
        projectId,
        runId,
        requirements,
        workflowTemplate,
        requirePrdApproval: true,
        initialFiles,
        iterationFeedback,
        parentRunId,
        resumeFrom: {
          mode: 'approve_prd',
          meetingResult,
          approval: approvalRecord,
          priorReceipts,
          priorDurationMs,
          priorNodeTraces,
          priorArtifacts,
        },
      });
      const updated = store.getRun(projectId, runId);
      return {
        run: updated.run,
        automaticDelivery: await this.status(updated.project, updated.run),
      };
    },

    async iterate(projectId, sourceRunId, input = {}, _subject = null) {
      if (!input || typeof input !== 'object' || input.modelUsageConfirmed !== true) {
        throw Object.assign(new Error('基于当前版本继续修改需要明确确认模型调用授权（modelUsageConfirmed: true）。'), { status: 400 });
      }
      const feedback = typeof input.feedback === 'string' ? input.feedback.trim() : '';
      if (!feedback || feedback.length > 8000) {
        throw Object.assign(new Error('请填写 1 至 8000 字的具体修改或优化意见。'), { status: 400 });
      }
      const { project, run: sourceRun } = store.getRun(projectId, sourceRunId);
      const { entries } = await readVerifiedArchive(sourceRun);
      const shell = await getWebShellFiles();
      const shellPaths = new Set(shell.map(file => file.path));
      const initialFiles = validateWebDeliverySources(
        [...entries]
          .filter(([name]) => !name.startsWith('delivery/') && !GENERATED_DELIVERY_DOC_PATHS.has(name) && !shellPaths.has(name))
          .map(([name, file]) => ({ path: name, content: file.content })),
      );
      const rawSource = project.source?.content ?? project.source?.text ?? '';
      const baseRequirements = entries.get('delivery/requirements.md')?.content?.trim() || String(rawSource).trim();
      if (!baseRequirements) {
        throw Object.assign(new Error('项目缺少基础需求正文，无法发起增量迭代。'), { status: 400 });
      }
      const workflowTemplate = normalizeWorkflowTemplate(input.workflowTemplate ?? sourceRun.workflowTemplate);
      return launchAgenticRun({
        projectId,
        requirements: baseRequirements,
        workflowTemplate,
        expectedSourceRevision: sourceRun.sourceRevision,
        expectedSourceGeneration: sourceRun.sourceGeneration,
        initialFiles,
        iterationFeedback: feedback,
        parentRunId: sourceRun.id,
      });
    },

    async status(_project, run, { mayStop = true } = {}) {
      const ad = run.automaticDelivery ?? {};
      const status = ad.status ?? 'unknown';
      const phase = ad.phase ?? null;
      const workflowTemplate = normalizeWorkflowTemplate(ad.workflowTemplate ?? run.workflowTemplate);
      const canRequestStop = Boolean(mayStop && (activeRuns.has(run.id) || status === 'awaiting_prd_approval'));
      const downloadAvailable = Boolean(
        status === 'completed'
        && ad.delivery?.sha256
        && (!ad.releaseVerification || ad.releaseVerification.status === 'checks_passed'),
      );
      const canRetryArchiveVerification = Boolean(
        mayStop
        && !activeRuns.has(run.id)
        && status === 'failed'
        && phase === 'verifying_archive'
        && ad.delivery?.sha256,
      );
      const phaseLabel = {
        meeting: '多角色需求评审会议进行中（产品 / 架构 / 测试三席并发讨论 + 主持人收敛 PRD）…',
        awaiting_prd_approval: '多角色需求会议已收敛 PRD 基线，暂停等待人工确认或提出修订意见。',
        spec: '正在基于 PRD 基线生成结构化设计规格…',
        planning: workflowTemplate === 'standard'
          ? 'PM Agent 正在拆解开发任务并生成编排 DAG（作业2）…'
          : '正在整理基础任务视图…',
        design_review: '正在执行前置设计评审、测试计划左移（Test Matrix）与 RMMM 风险评估…',
        coding: '正在按 PM 任务编排执行工具循环编码与自检…',
        coding_turn: `正在编码与自检（第 ${ad.progress?.attempt ?? 1} 轮 · Turn ${ad.progress?.turn ?? 1}）…`,
        self_check: '正在执行沙盒测试与无头 Edge 双视口冒烟自检…',
        acceptance: '正在启动独立验收…',
        generate_tests: '正在生成独立 HTTP 与 Edge 测试脚本…',
        execute_tests: '正在执行独立 HTTP、SQLite 重启与桌面/窄屏 Edge 验收…',
        independent_review: '正在执行独立代码审查与三分类路由…',
        sealing: '正在封存含规格/任务/证据的交付 ZIP…',
        verifying_archive: '正在干净目录解包复验 ZIP（npm start + 独立脚本）…',
        completed: '已完成规格、任务编排、独立验收与干净目录 ZIP 复验，可下载正式源码。',
        interrupted: ad.error || '上次运行因服务重启中断。',
      };
      const message = status === 'failed'
        ? (ad.error || 'Agentic 自动交付失败。')
        : status === 'stopped'
          ? '已停止 Agentic 自动交付。'
          : (phaseLabel[phase] || phaseLabel[status] || '正在推进 SE 自动交付工作流…');
      return {
        enabled: true,
        engine: 'agentic',
        workflowTemplate,
        requirePrdApproval: Boolean(ad.requirePrdApproval ?? run.requirePrdApproval),
        prdApproval: ad.prdApproval ?? run.prdApproval ?? null,
        meeting: ad.meeting ?? null,
        runId: run.id,
        status,
        stage: STAGE_MAP[phase] ?? (status === 'completed' ? 'delivery' : 'source'),
        phase,
        message,
        progress: ad.progress ?? null,
        spec: ad.spec ?? run.spec ?? null,
        schedule: run.schedule ?? null,
        rtm: run.rtm ?? null,
        integrationReport: run.integrationReport ?? null,
        psp: run.psp ?? null,
        taskStatuses: run.taskStatuses ?? null,
        layerCommits: run.layerCommits ?? [],
        taskCount: Array.isArray(run.tasks) ? run.tasks.length : 0,
        specRevision: run.specRevision ?? null,
        planRevision: run.planRevision ?? null,
        nodeTraces: run.nodeTraces ?? null,
        attempts: ad.attempts ?? [],
        usage: ad.usage ?? null,
        delivery: ad.delivery ?? null,
        releaseVerification: ad.releaseVerification ?? null,
        durationMs: ad.durationMs ?? null,
        error: ad.error ?? null,
        mayStop: canRequestStop,
        canRequestStop,
        canRetryArchiveVerification,
        downloadReady: downloadAvailable,
        downloadAvailable,
        previewAvailable: downloadAvailable,
        preview: previews.serialize(run.id),
        manifestAvailable: downloadAvailable,
        canIterate: Boolean(mayStop && downloadAvailable && !activeRuns.has(run.id)),
        parentRunId: ad.parentRunId ?? run.parentRunId ?? null,
        iterationFeedback: ad.iterationFeedback ?? run.iterationFeedback ?? null,
      };
    },

    async stop(projectId, runId) {
      const active = activeRuns.get(runId);
      if (active) {
        active.controller.abort(new Error('stopped_by_user'));
        await persistRunState(projectId, runId, { status: 'stopping', phase: 'stopping' });
      } else {
        const { run } = store.getRun(projectId, runId);
        if (run.automaticDelivery?.status === 'awaiting_prd_approval') {
          await persistRunState(projectId, runId, {
            status: 'stopped',
            phase: 'stopped',
            error: null,
          }, (targetRun, ts) => {
            appendEvent(targetRun, { level: 'warn', stageId: 'spec', message: '用户在 PRD 待确认阶段停止了本次运行。', time: ts });
          });
        }
      }
      const { run } = store.getRun(projectId, runId);
      return this.status(null, run, { mayStop: false });
    },

    async download(_project, run) {
      const ad = run.automaticDelivery;
      if (!ad || ad.status !== 'completed' || !ad.delivery?.sha256
        || (ad.releaseVerification && ad.releaseVerification.status !== 'checks_passed')) {
        throw Object.assign(new Error('该交付尚未通过完整验收与干净目录复验，不能下载正式源码包。'), { status: 409 });
      }
      const paths = archivePaths(run.id);
      const info = await lstat(paths.zip).catch(() => null);
      if (!info || !info.isFile()) {
        throw Object.assign(new Error('交付源码包不存在。'), { status: 404 });
      }
      const bytes = await readFile(paths.zip);
      if (hash(bytes) !== ad.delivery.sha256) {
        throw Object.assign(new Error('交付源码包校验和与记录不一致。'), { status: 409 });
      }
      return {
        filename: ad.delivery.filename || `delivery-${run.id.slice(0, 8)}.zip`,
        bytes,
        sha256: ad.delivery.sha256,
      };
    },

    async verifyArchive(project, run) {
      const ad = run.automaticDelivery;
      const retryable = Boolean(ad && ad.delivery?.sha256 && (ad.status === 'completed' || (ad.status === 'failed' && ad.phase === 'verifying_archive')));
      if (!retryable) {
        throw Object.assign(new Error('该运行没有可复验的已封存源码包。'), { status: 409 });
      }
      const paths = archivePaths(run.id);
      const info = await lstat(paths.zip).catch(() => null);
      if (!info || !info.isFile()) {
        throw Object.assign(new Error('交付源码包不存在。'), { status: 404 });
      }
      const bytes = await readFile(paths.zip);
      if (hash(bytes) !== ad.delivery.sha256) {
        throw Object.assign(new Error('交付源码包校验和与记录不一致。'), { status: 409 });
      }
      await mkdir(scratchWorkDir, { recursive: true, mode: 0o700 });
      const rv = await verifyAgenticDeliveryArchive({
        zipBytes: bytes,
        expectedSha256: ad.delivery.sha256,
        outputDir: scratchWorkDir,
        executable,
        startRuntime,
        launchBrowser,
        runBrowser,
        coldStartCheck,
      });
      const projectId = project?.id ?? run.projectId;
      if (projectId && ad.status === 'failed' && ad.phase === 'verifying_archive') {
        if (rv.status === 'checks_passed') {
          await persistRunState(projectId, run.id, {
            status: 'completed',
            phase: 'completed',
            releaseVerification: rv,
            error: null,
          }, (targetRun, ts) => {
            updateStageStatus(targetRun.stages, 'export', 'succeeded', ts);
            appendEvent(targetRun, {
              level: 'success',
              stageId: 'export',
              message: '干净目录 ZIP 重新复验通过（0 新增模型调用），已放行正式源码下载。',
              time: ts,
            });
          });
        } else {
          const failureMsg = formatArchiveVerificationFailure(rv);
          await persistRunState(projectId, run.id, {
            status: 'failed',
            phase: 'verifying_archive',
            releaseVerification: rv,
            error: failureMsg,
          }, (targetRun, ts) => {
            updateStageStatus(targetRun.stages, 'export', 'failed', ts, failureMsg);
            appendEvent(targetRun, {
              level: 'error',
              stageId: 'export',
              message: failureMsg,
              time: ts,
            });
          });
        }
      }
      return rv;
    },

    async manifest(_project, run) {
      const { archiveHash, entries } = await readVerifiedArchive(run);
      const shell = await getWebShellFiles();
      const shellPaths = new Set(shell.map(file => file.path));
      const files = [];
      const counts = { source: 0, runtime: 0, delivery: 0 };
      let totalBytes = 0;
      for (const [entryPath, entry] of [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
        const category = entryPath.startsWith('delivery/') || GENERATED_DELIVERY_DOC_PATHS.has(entryPath)
          ? 'delivery'
          : (shellPaths.has(entryPath) ? 'runtime' : 'source');
        const bytes = Buffer.byteLength(entry.content, 'utf8');
        counts[category] += 1;
        totalBytes += bytes;
        files.push({
          path: entryPath,
          bytes,
          sha256: hash(entry.content),
          category,
        });
      }
      return {
        archiveHash,
        sourceHash: run.automaticDelivery?.delivery?.sourceHash ?? '',
        totalFiles: files.length,
        totalBytes,
        counts,
        files,
        verifyCommand: `POST /api/projects/${run.projectId}/runs/${run.id}/automatic-delivery/verify-archive`,
      };
    },

    async readArchiveFile(_project, run, filePath) {
      if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('..') || filePath.startsWith('/')) {
        throw Object.assign(new Error('无效的交付包文件路径。'), { status: 400 });
      }
      const { entries } = await readVerifiedArchive(run);
      const entry = entries.get(filePath.trim());
      if (!entry) {
        throw Object.assign(new Error(`交付包中不存在文件：${filePath}`), { status: 404 });
      }
      return {
        path: filePath.trim(),
        content: entry.content,
        bytes: Buffer.byteLength(entry.content, 'utf8'),
      };
    },

    async startPreview(_project, run) {
      const { archiveHash, entries } = await readVerifiedArchive(run);
      return previews.start({ run, archiveHash, entries });
    },

    async stopPreview(_project, run) {
      return previews.stop(run.id);
    },

    async shutdown() {
      for (const active of activeRuns.values()) {
        active.controller.abort(new Error('server_shutdown'));
      }
      await Promise.allSettled([
        ...[...activeRuns.values()].map(active => active.promise),
        ...inFlightTasks,
        previews.stopAll(),
      ]);
      await Promise.allSettled([...persistQueues.values()]);
    },
  };
}

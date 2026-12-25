import { useCallback } from 'react';
import { studioApi } from './api';
import type { RetryNodeRequest } from './contracts';
import type { ConfirmOptions } from './ConfirmModal';
import type { RunContextValue } from './RunContext';
import type {
  AppProfile,
  AutomaticDeliveryStatus,
  ExecutionMode,
  HumanDecisionAction,
  HumanDecisionRequest,
  ProjectSummary,
  RunRecord,
  StudioViewId,
} from './types';

export function resolvePrdDraftToken(
  run: Pick<RunRecord, 'id' | 'prdApproval'> | null | undefined,
  ad: Pick<AutomaticDeliveryStatus, 'prdApproval' | 'meeting'> | null | undefined,
): { slot: string; token: string } {
  const runId = run?.id ?? '';
  const approval = ad?.prdApproval ?? run?.prdApproval;
  const round = approval?.round ?? ad?.meeting?.round ?? 1;
  const token = approval?.challengeId?.trim() || approval?.prdHash?.trim() || ad?.meeting?.prdHash?.trim() || '';
  return { slot: `${runId}:${round}`, token };
}

export function resolveActiveGateChallengeId(
  run: Pick<RunRecord, 'pendingGateChallenge'> | null | undefined,
  nodeId: string,
): string | undefined {
  const challenge = run?.pendingGateChallenge;
  const challengeId = typeof challenge?.challengeId === 'string' ? challenge.challengeId.trim() : '';
  if (!challengeId) return undefined;
  if (challenge?.nodeId && challenge.nodeId !== nodeId) return undefined;
  return challengeId;
}

export function buildHumanDecisionPayload(
  nodeId: string,
  action: HumanDecisionAction,
  feedback?: string,
  challengeId?: string | null,
): HumanDecisionRequest {
  const trimmedChallenge = typeof challengeId === 'string' ? challengeId.trim() : '';
  return {
    nodeId,
    action,
    ...(feedback !== undefined ? { feedback } : {}),
    ...(trimmedChallenge ? { challengeId: trimmedChallenge } : {}),
  };
}

export function useStudioActions({
  ctx,
  runMutation,
  confirm,
  setView,
  selectStage,
  showToast,
  closeNewProject,
  closeDeliveryModal,
}: {
  ctx: RunContextValue;
  runMutation: <T>(task: () => Promise<T>, opts?: { successToast?: string; fallbackError?: string; rethrow?: boolean }) => Promise<T | undefined>;
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
  setView: (v: StudioViewId) => void;
  selectStage: (stageId: string) => void;
  showToast: (msg: string) => void;
  closeNewProject: () => void;
  closeDeliveryModal: () => void;
}) {
  const ad = ctx.automatic ?? ctx.currentRun?.automaticDelivery ?? null;

  const handleCreateProject = useCallback(async (payload: { name?: string; filename: string; content?: string; fileBase64?: string; appProfile?: AppProfile }) => {
    await runMutation(async () => {
      const { project: created } = await studioApi.createProject(payload);
      const { projects: list } = await studioApi.listProjects();
      ctx.setProjects(list);
      closeNewProject();
      await ctx.loadProject(created.id);
      setView('overview');
      showToast(`已创建项目「${created.name}」`);
    }, { rethrow: true });
  }, [ctx, runMutation, closeNewProject, setView, showToast]);

  const handleDeleteProject = useCallback(async (target: ProjectSummary) => {
    const ok = await confirm({
      title: '删除项目',
      message: `确认删除项目「${target.name}」？该项目下的运行记录与本地产物将一并清除。`,
      confirmLabel: '确认删除',
      tone: 'danger',
    });
    if (!ok) return;
    await runMutation(async () => {
      await studioApi.deleteProject(target.id, target.name);
      const { projects: list } = await studioApi.listProjects();
      ctx.setProjects(list);
      if (ctx.project?.id === target.id) {
        if (list[0]) await ctx.loadProject(list[0].id);
        else { ctx.setProject(null); ctx.setAutomatic(null); }
      }
    }, { successToast: '项目已删除', fallbackError: '删除失败' });
  }, [ctx, confirm, runMutation]);

  const handleSaveSource = useCallback(async (content: string) => {
    if (!ctx.project) return;
    const rev = ctx.project.sourceVersion?.revision ?? ctx.project.currentSourceRevision ?? '';
    const gen = ctx.project.sourceVersion?.generation ?? ctx.project.sourceGeneration ?? 0;
    await runMutation(async () => {
      await studioApi.updateSource(ctx.project!.id, rev, gen, ctx.project!.source?.filename || 'requirements.md', content);
      await ctx.loadProject(ctx.project!.id, ctx.currentRun?.id);
    }, { successToast: '已发布新版本需求', fallbackError: '保存需求失败', rethrow: true });
  }, [ctx, runMutation]);

  const handleStartDelivery = useCallback(async (opts: {
    stagePolicy?: import('./contracts').StagePolicy;
    engine: 'agentic' | 'legacy';
    workflowTemplate: 'standard' | 'fast';
    preparationMode?: 'efficient' | 'deliberate' | 'legacy';
    workflowPreset?: import('./contracts').WorkflowPreset;
    enableE2e?: boolean;
    enableReview?: boolean;
    enableAutoRework?: boolean;
    requirePrdApproval: boolean;
    workflowVersionId?: string;
    executionMode?: ExecutionMode;
    targetRepoPath?: string;
    sourceCommit?: string | null;
  }) => {
    if (!ctx.project) return;
    await runMutation(async () => {
      const { run } = await studioApi.startRun(ctx.project!.id, {
        expectedSourceRevision: ctx.project!.sourceVersion?.revision ?? ctx.project!.currentSourceRevision,
        expectedSourceGeneration: ctx.project!.sourceVersion?.generation ?? ctx.project!.sourceGeneration,
        modelUsageConfirmed: true,
        ...opts,
      });
      closeDeliveryModal();
      await ctx.loadProject(ctx.project!.id, run.id);
      const goMeeting = opts.requirePrdApproval && opts.workflowTemplate === 'standard' && opts.workflowPreset !== 'single_dev_mvp';
      setView(goMeeting ? 'meeting' : 'execution');
    }, { successToast: '已启动自动开发并交付工作流', fallbackError: '启动交付失败' });
  }, [ctx, runMutation, closeDeliveryModal, setView]);

  const handleStopDelivery = useCallback(async () => {
    if (!ctx.project || !ctx.currentRun) return;
    const ok = await confirm({
      title: '停止当前运行',
      message: '确认停止当前正在执行的自动交付？已完成的检查点将保留。',
      confirmLabel: '确认停止',
      tone: 'danger',
    });
    if (!ok) return;
    await runMutation(async () => {
      await studioApi.stopAutomatic(ctx.project!.id, ctx.currentRun!.id);
      await ctx.refreshCurrentRun();
    }, { successToast: '已请求停止当前运行', fallbackError: '停止失败' });
  }, [ctx, confirm, runMutation]);

  const handleMergeBranch = useCallback(async () => {
    if (!ctx.project || !ctx.currentRun) return;
    const ok = await confirm({
      title: '合并候选分支',
      message: `确认将已验收通过的分支「${ctx.currentRun.gitBranch || '候选分支'}」以 --no-ff 方式合并回主仓库？`,
      confirmLabel: '确认合并',
      tone: 'primary',
    });
    if (!ok) return;
    await runMutation(async () => {
      const res = await studioApi.mergeBranch(ctx.project!.id, ctx.currentRun!.id);
      await ctx.refreshCurrentRun();
      showToast(`已成功合并至 ${res.merge.targetBranch} (${res.merge.mergeCommitSha.slice(0, 8)})`);
    }, { fallbackError: '分支合并失败' });
  }, [ctx, confirm, runMutation, showToast]);

  const handleRunControl = useCallback(async (action: () => Promise<unknown>, toast: string, fallback: string) => {
    if (!ctx.project || !ctx.currentRun) return;
    await runMutation(async () => {
      await action();
      await ctx.refreshCurrentRun();
    }, { successToast: toast, fallbackError: fallback });
  }, [ctx, runMutation]);

  const handleIterate = useCallback(async (feedback: string) => {
    if (!ctx.project || !ctx.currentRun) return;
    await runMutation(async () => {
      const { run } = await studioApi.iterateDelivery(ctx.project!.id, ctx.currentRun!.id, feedback);
      await ctx.loadProject(ctx.project!.id, run.id);
      setView('execution');
    }, { successToast: '已基于当前交付源码启动新一轮增量修改', fallbackError: '启动增量修改失败' });
  }, [ctx, runMutation, setView]);

  const handleHumanDecision = useCallback(async (
    nodeId: string,
    action: HumanDecisionAction,
    feedback?: string,
    challengeId?: string | null,
  ) => {
    if (!ctx.project || !ctx.currentRun) return;
    const resolvedChallengeId = challengeId !== undefined
      ? challengeId
      : resolveActiveGateChallengeId(ctx.currentRun, nodeId);
    const payload = buildHumanDecisionPayload(nodeId, action, feedback, resolvedChallengeId);
    await runMutation(async () => {
      await studioApi.humanDecision(ctx.project!.id, ctx.currentRun!.id, payload);
      await ctx.refreshCurrentRun();
    }, {
      successToast: action === 'approve' ? '已批准继续执行' : action === 'revise' ? '已提交意见并重跑' : '已驳回并停止',
      fallbackError: '人工决策提交失败',
      rethrow: true,
    });
  }, [ctx, runMutation]);

  const handlePrdDecision = useCallback(async (action: 'approve' | 'revise', text?: string) => {
    if (!ctx.project || !ctx.currentRun) return;
    const challengeId = ad?.prdApproval?.challengeId ?? ctx.currentRun.prdApproval?.challengeId;
    const expectedPrdHash = ad?.prdApproval?.prdHash
      ?? ctx.currentRun.prdApproval?.prdHash
      ?? ad?.meeting?.prdHash
      ?? undefined;
    await runMutation(async () => {
      await studioApi.approvePrd(ctx.project!.id, ctx.currentRun!.id, {
        action,
        expectedPrdHash,
        ...(challengeId ? { challengeId } : {}),
        ...(action === 'approve' ? { note: text } : { feedback: text }),
      });
      ctx.setPrdDraft('');
      await ctx.loadProject(ctx.project!.id, ctx.currentRun!.id);
      setView(action === 'approve' ? 'execution' : 'meeting');
    }, {
      successToast: action === 'approve' ? 'PRD 基线已批准，进入架构设计与编码' : '已提交修订意见，重新召开需求会议',
      fallbackError: 'PRD 决策提交失败',
      rethrow: true,
    });
  }, [ctx, ad, runMutation, setView]);

  const handleRetryNode = useCallback(async (nodeId: string, feedback: string, reportSelection?: RetryNodeRequest['reportSelection']) => {
    if (!ctx.project || !ctx.currentRun) return;
    await runMutation(async () => {
      await studioApi.retryNode(ctx.project!.id, ctx.currentRun!.id, {
        nodeId,
        reportSelection,
        ...(feedback ? { feedback } : {}),
        modelUsageConfirmed: true,
      });
      await ctx.refreshCurrentRun();
      if (!reportSelection) selectStage(nodeId);
    }, { successToast: reportSelection ? '已开始返工，复测结果会更新到报告中' : `已从节点「${nodeId}」发起重试`, fallbackError: '节点重试失败', rethrow: true });
  }, [ctx, runMutation, selectStage]);

  return {
    handleCreateProject,
    handleDeleteProject,
    handleSaveSource,
    handleStartDelivery,
    handleStopDelivery,
    handleMergeBranch,
    handleRunControl,
    handleHumanDecision,
    handleIterate,
    handlePrdDecision,
    handleRetryNode,
  };
}

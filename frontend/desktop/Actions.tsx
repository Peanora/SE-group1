import { unityIntent } from '../../lib/runtime/unity-intent.mjs';
import { useState, useEffect } from 'react';
import { StageEditor, stageWarning, supportsStages, defaultPolicy } from '../studio/stages/StageEditor';
import type { StagePolicy } from '../studio/contracts';
import { Check, CirclePause, Play, RotateCcw, Square, X, ListChecks } from 'lucide-react';
import { useRunContext } from '../studio/RunContext';
import { studioApi } from '../studio/api';
import type { WorkflowVersionRecord } from '../studio/contracts';
import { desktop, reason, stageLabel, stages } from './bridge';
import { PlanDetail, planTitle, useModelPlan, WorkflowControls, type WorkflowControlsProps } from './WorkflowControls';

export type Intent =
  | 'start'
  | 'pause'
  | 'retry'
  | 'iterate'
  | 'approve'
  | 'revise'
  | 'decision'
  | 'inspect'
  | 'resume'
  | 'stop'
  | 'ask';
const names: Record<Intent, string> = {
  start: '开始开发',
  pause: '暂停并保留意见',
  retry: '提交返工',
  iterate: '基于交付包迭代',
  approve: '批准当前版本',
  revise: '退回修订',
  decision: '提交修订意见',
  inspect: '查看运行详情',
  resume: '继续运行',
  stop: '停止运行',
  ask: '咨询主管',
};
export type Request = {
  action: Intent;
  text: string;
  runId?: string;
  projectId: string;
  challenge?: string;
  status: string;
  revision?: string;
  proposalId?: string;
  engineeringNode?: string;
  priorEngineering?: boolean;
  independent?: { id: string; goal: string }[];
  workflow?: boolean;
  strategy?: { mode: string; reason: string };
  recommendedVersionId?: string;
  template?: 'standard'|'fast';
};
type Props = {
  req: Request;
  dir?: string;
  template: 'standard' | 'fast';
  modelSummary?: string;
  controls: WorkflowControlsProps;
  busy: boolean;
  dismiss: () => void;
  perform: (fn: () => Promise<void>) => void;
  ask: (text: string) => Promise<void>;
  done: (text: string, runId?: string) => Promise<void>;
};

export function Control({ req, dir, template, modelSummary, controls, busy, dismiss, perform, ask, done }: Props) {
  const { project, setProject, currentRun: run, automatic: ad, activeRunStatus } = useRunContext();
  const [webApproval, setWebApproval] = useState(!req.proposalId);
  const [repoApproval, setRepoApproval] = useState(false);
  const editablePlan = ['start', 'iterate', 'retry'].includes(req.action);
  const modelSelection = controls.selection ?? { targetId: 'spec' };
  const selection = useModelPlan(editablePlan, controls.selection, controls.catalog);
  const [readiness, ready] = useState<string>('');
  useEffect(() => {
    if (req.action !== 'start') return;
    studioApi
      .health()
      .then(({ agenticDelivery: data }) => {
        const missing = [];
        if (data?.ready === false && !data.sandboxConfigured)
          missing.push('未检测到执行沙箱，请检查本机 Codex 或 EXECUTION_SANDBOX_EXE。');
        ready(missing.join(' '));
      })
      .catch((e) => ready(reason(e)));
  }, [req.action]);
  const [useRepo, setUseRepo] = useState(Boolean(dir) && (!req.proposalId || !!unityIntent(req.text)));
  const [adaptive, setAdaptive] = useState(true);
  const [fullMeeting, setFullMeeting] = useState(false);
  const [policy, setPolicy] = useState<StagePolicy | undefined>(defaultPolicy);
  const [selectedIds, selectIndependent] = useState<string[]>([]);
  const [choice, choose] = useState<string>(template);
  const [versions, setVersions] = useState<WorkflowVersionRecord[]>([]);
  const [versionIssue, setVersionIssue] = useState('');
  const workflowStart = req.workflow && req.action === 'start';
  useEffect(() => {
    if (!workflowStart) return;
    let live = true;
    studioApi.getWorkflowDraft(req.projectId).then(
      (result) => {
        if (live) setVersions(result.versions.filter(v => v.graph.executionMode === 'greenfield' && v.validation.valid));
      },
      (e) => { if (live) setVersionIssue(reason(e)); },
    );
    return () => { live = false; };
  }, [workflowStart, req.projectId]);
  const approval = useRepo ? repoApproval : webApproval;
  const setApproval = useRepo ? setRepoApproval : setWebApproval;
  const version = !useRepo && workflowStart ? versions.find(v => v.id === choice) : undefined;
  const selectedTemplate = useRepo || version ? 'standard' : workflowStart ? (choice === 'fast' ? 'fast' : 'standard') : template;
  const canAdapt = workflowStart && !useRepo && !version && selectedTemplate === 'standard';
  const staged = !useRepo && !version && selectedTemplate === 'standard' && supportsStages(project?.appProfile);
  const stagePolicy = staged ? policy : undefined;
  const selected = workflowStart ? req.independent?.filter(n => selectedIds.includes(n.id)).map(n => n.id) : undefined;
  const independentIds = selected?.length ? selected : undefined;
  const independent = !!independentIds;
  const selectedNodes = version?.graph.nodes.filter(n => n.enabled);
  const humanNodes = selectedNodes?.filter(n => n.requireHumanApproval).map(n => n.title || stageLabel(n.id));
  const [edited, setEdited] = useState(req.text);
  const action = req.action;
  const graph = run?.workflowGraph?.nodes;
  const nodes = graph?.length ? graph.filter((n) => n.enabled).map((n) => n.id) : stages.map((s) => s[0]);
  const traces = run?.nodeTraces ?? ad?.nodeTraces;
  const failed = ['failed', 'stopped', 'interrupted_recoverable'].includes(activeRunStatus || '');
  const enabled = nodes.filter(
    (id) => (failed && run?.currentNodeId === id) || !['pending', 'skipped'].includes(
      traces?.[id]?.status ?? run?.stages?.find((s) => s.id === id)?.status ?? 'pending',
    ),
  );
  const [requested, setTarget] = useState(() =>
    req.text && enabled.includes('meeting')
      ? 'meeting'
      : (enabled.find((id) => traces?.[id]?.status === 'failed') ??
        enabled.find((id) => failed && id === run?.currentNodeId) ?? enabled.at(-1) ?? ''),
  );
  const repositoryRetry = action === 'retry' && run?.executionMode === 'brownfield';
  const [legacy, setLegacy] = useState<boolean | null>(repositoryRetry ? null : false);
  const [repair, setRepair] = useState(true);
  const thread = { projectId: req.projectId, runId: req.runId };
  useEffect(() => {
    if (!repositoryRetry) return;
    let live = true;
    desktop<boolean>('impact', { ...thread, checkDefaults: true }).then(
      (available) => { if (live) setLegacy(available); },
      () => { if (live) setLegacy(false); },
    );
    return () => { live = false; };
  }, [repositoryRetry, req.projectId, req.runId]);
  const useRepositoryDefaults = Boolean(legacy && repair);
  const choices = useRepositoryDefaults ? enabled.filter((id) => !['review', 'release', 'e2e_test'].includes(id)) : enabled;
  const target = choices.includes(requested) ? requested : choices.at(-1) ?? '';
  const [scope, setScope] = useState<{ target: string; repair: boolean; nodes?: string[]; error?: string }>();
  useEffect(() => {
    if (action !== 'retry' || !target || legacy === null) return;
    let live = true;
    desktop<string[]>('impact', { ...thread, target, useRepositoryDefaults }).then(
      (nodes) => { if (live) setScope({ target, repair: useRepositoryDefaults, nodes }); },
      (e) => { if (live) setScope({ target, repair: useRepositoryDefaults, error: reason(e) }); },
    );
    return () => { live = false; };
  }, [action, target, req.projectId, req.runId, legacy, useRepositoryDefaults]);
  const impact = scope?.target === target && scope.repair === useRepositoryDefaults ? scope : undefined;
  const approvingMeeting = activeRunStatus === 'awaiting_prd_approval' ||
    (activeRunStatus === 'awaiting_human' && (run?.pendingHumanNodeId ?? run?.currentNodeId) === 'meeting');
  const needsReason = action === 'approve' && approvingMeeting && Boolean(traces?.meeting?.meetingAudit?.blockers?.length);
  const gate = ad?.prdApproval ?? run?.prdApproval;
  const challenge =
    activeRunStatus === 'awaiting_prd_approval' ? gate?.challengeId : run?.pendingGateChallenge?.challengeId;
  const stale =
    req.projectId !== project?.id ||
    req.runId !== run?.id ||
    req.status !== activeRunStatus ||
    req.challenge !== challenge ||
    req.revision !== (project?.sourceVersion?.revision ?? project?.currentSourceRevision);
  const model = !['pause', 'stop', 'inspect'].includes(action);
  const canEdit = ['revise', 'decision', 'iterate', 'retry', 'approve'].includes(action);
  const text = edited.trim();
  const source = project?.source?.content ?? project?.source?.text ?? '';
  const dispatch = async () => {
    if (!project || stale) return;
    const pid = project.id;
    if (action === 'ask') {
      await ask(req.text);
      dismiss();
      return;
    }
    let resultId = run?.id;
    if (action === 'start') {
      let startFrom = (await studioApi.getProject(pid)).project;
      setProject(startFrom);
      const latestSource = startFrom.source?.content ?? startFrom.source?.text ?? '';
      const targetProposed =
        req.proposalId && action === 'start'
          ? startFrom.source?.filename === '会话.md' || req.priorEngineering
            ? text
            : `${latestSource}\n\n本次补充要求\n${text}`
          : latestSource;
      if (
        req.proposalId &&
        targetProposed &&
        targetProposed.trim().replaceAll('\r\n', '\n') !== latestSource.trim().replaceAll('\r\n', '\n')
      ) {
        const revision = startFrom.sourceVersion?.revision ?? startFrom.currentSourceRevision;
        const generation = startFrom.sourceVersion?.generation ?? startFrom.sourceGeneration;
        if (!revision || generation == null) throw Error('缺少会话版本，请刷新。');
        await studioApi.updateSource(pid, revision, generation, '需求.md', targetProposed);
        startFrom = (await studioApi.getProject(pid)).project;
        setProject(startFrom);
        const current = startFrom.source?.content ?? startFrom.source?.text ?? '';
        if (current.trim().replaceAll('\r\n', '\n') !== targetProposed.trim().replaceAll('\r\n', '\n'))
          throw Error('需求已变化，未启动开发。请刷新后核对。');
      }
      const repo = useRepo && dir ? (await studioApi.inspectGitRepo(dir, {
        autoInit: true, bootstrapRequest: targetProposed,
      })).repo : null;
      const revision = startFrom.sourceVersion?.revision ?? startFrom.currentSourceRevision;
      const generation = startFrom.sourceVersion?.generation ?? startFrom.sourceGeneration;
      const requirePrdApproval = version ? undefined : selectedTemplate === 'standard' && (approval || !!stagePolicy?.origin);
      const repository = repo ? { targetRepoPath: repo.repoPath, sourceCommit: repo.sourceCommit } : {};
      const assistantTicket = workflowStart
        ? await desktop<{ turnId: string; ticket: string }>('assistant', {
            projectId: pid, id: req.proposalId, verb: 'prepareDevelopment', folder: dir,
            revision, generation, mode: repo ? 'brownfield' : 'greenfield',
            nodeId: req.engineeringNode, stagePolicy, continueIndependent: independent, independentIds,
            adaptive: Boolean(canAdapt && adaptive),
            template: selectedTemplate, versionId: version?.id,
            modelSelection, requirePrdApproval, ...repository,
          })
        : undefined;
      const { run: created } = await studioApi.startRun(pid, {
        expectedSourceRevision: revision,
        expectedSourceGeneration: generation,
        assistantTicket,
        stagePolicy, continueIndependent: independent, independentIds,
        workflowVersionId: version?.id,
        modelUsageConfirmed: true,
        modelSelection,
        workflowTemplate: selectedTemplate,
        ...(!version && !useRepo && selectedTemplate === 'standard'
          ? { preparationMode: fullMeeting ? 'deliberate' : 'efficient' }
          : {}),
        requirePrdApproval,
        ...(repo ? { executionMode: 'brownfield', ...repository } : {}),
      });
      resultId = created.id;
    } else if (run) {
      const id = run.id;
      if (action === 'iterate') resultId = (await studioApi.iterateDelivery(pid, id, text, template, modelSelection)).run.id;
      if (action === 'pause') await studioApi.pauseRun(pid, id);
      if (action === 'resume') await studioApi.resumeRun(pid, id);
      if (action === 'stop') await studioApi.stopAutomatic(pid, id);
      if (action === 'retry')
        await studioApi.retryNode(pid, id, {
          nodeId: target, feedback: text, modelUsageConfirmed: true, modelSelection,
          ...(useRepositoryDefaults ? { useRepositoryDefaults: true } : {}),
        });
      if (action === 'revise' || action === 'decision' || action === 'approve') {
        const choice = action === 'approve' ? 'approve' : 'revise';
        if (activeRunStatus === 'awaiting_prd_approval') {
          if (!gate?.challengeId || !gate.prdHash) throw Error('审批信息不完整，请在完整工作台核对。');
          await studioApi.approvePrd(pid, id, {
            action: choice,
            expectedPrdHash: gate.prdHash,
            challengeId: gate.challengeId,
            ...(choice === 'approve' ? { note: text } : { feedback: text }),
          });
        } else {
          const node = run.pendingHumanNodeId || run.currentNodeId;
          if (!node) throw Error('请在完整工作台核对待审批节点。');
          await studioApi.humanDecision(pid, id, {
            action: choice,
            nodeId: node,
            challengeId: challenge,
            feedback: text,
          });
        }
      }
    }
    dismiss();
    const messages: Partial<Record<Intent, string>> = {
      start: '已启动开发流程',
      pause: '已提交暂停并保留意见。等待检查点暂停后可提交返工。',
      retry: '已从「' + stageLabel(target) + '」开始返工',
      approve: '已批准当前版本，继续执行',
      iterate: '已启动新一轮迭代',
      revise: '已退回修订',
      decision: '已提交修订意见',
      resume: '已继续运行',
      stop: '已请求停止运行',
    };
    await done((messages[action] ?? names[action]) + (canEdit && text && text !== req.text ? '\n' + text : ''), resultId);
  };
  return (
    <div
      className="shade"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy) dismiss();
      }}
    >
      <section className="confirm" role="dialog" aria-modal="true" aria-label={names[action]}>
        <div className="subhead">
          <h3>{names[action]}</h3>
          <button autoFocus disabled={busy} aria-label="取消" onClick={dismiss}>
            <X />
          </button>
        </div>
        {action === 'start' && (
          <>
            {workflowStart && !useRepo ? (
              <>
                <label>开发工作流
                  <select aria-label="开发工作流" value={choice} onChange={e => choose(e.target.value)}>
                    <option value="standard">标准流程 · 需求确认与任务拆解</option>
                    <option value="fast">快速流程 · 沿用交付验收</option>
                    {versions.map(v => <option key={v.id} value={v.id}>{v.versionTag} · {v.label || '已锁定流程'}{v.id===req.recommendedVersionId && '（Agent 建议）'}</option>)}
                  </select>
                </label>
                {versionIssue && <p className="alert">无法加载已锁定的版本。{versionIssue}</p>}
                {version && selectedNodes && <p title={version.graphSha256}>
                  已锁定 {version.versionTag} · 启用 {selectedNodes.length} 个节点 ·
                  {' '}{humanNodes?.length ? '需确认 ' + humanNodes.join('、') : '未预设人工确认节点'}
                </p>}
                {version && selectedNodes && <details>
                  <summary>查看已锁定的节点与依赖</summary>
                  {selectedNodes.map(n => <p key={n.id}>
                    {n.title || stageLabel(n.id)}{n.dependsOn.length ? ' · 依赖 ' + n.dependsOn.map(stageLabel).join('、') : ''}
                  </p>)}
                </details>}
              </>
            ) : <p>{useRepo ? '已有仓库 · 按工作流执行增量开发' : (selectedTemplate === 'fast' ? '快速流程' : '标准流程') + ' · 新建项目'}</p>}
            {req.proposalId?<><p>确认后将下方要求保存为新的需求版本并单独授权开发流程。通用会话的剩余次数不会转入开发。</p>
              <textarea value={edited} aria-label="开发方案" rows={5} maxLength={16000} onChange={event=>setEdited(event.target.value)}/>
              {req.priorEngineering ? <p>本次工程单独保存需求版本。此前工程继续按原版本核验。</p> :
                project?.source?.filename!=='会话.md'&&<details><summary>保留并追加到原需求</summary><pre>{source}</pre></details>}</>:<pre>{source}</pre>}
            {!useRepo && readiness && <p className="alert">{readiness}</p>}
            {dir && (
              <label>
                <input type="checkbox" checked={useRepo} onChange={(e) => setUseRepo(e.target.checked)} />
                使用所选文件夹开发，已有仓库使用独立工作树
                <br />
                {dir}
              </label>
            )}
            {busy && useRepo && unityIntent(text) && <p role="status">正在准备 Unity 工程，首次导入可能需要几分钟。</p>}
            {useRepo && <p>空文件夹会按 Unity 或二维、三维游戏与仿真需求创建工程。主管按依赖、负责人和文件范围实时派工。遇到阻塞时会调用规划模型拆分或改派任务，工作流负责验收和审批。</p>}
            {canAdapt && <>
              <label>
                <input type="checkbox" checked={adaptive} onChange={e => setAdaptive(e.target.checked)} />
                让主 Agent 按任务规模安排开发
              </label>
              {adaptive && <p>{text === req.text.trim() && req.strategy?.mode !== 'configured' && req.strategy?.reason ? '初步判断 · ' + req.strategy.reason + '。' : ''}
                需求明确时直接按原文生成规格，遇到风险或依赖会补充研讨与规划。保留审批和独立验收。</p>}
            </>}
            {workflowStart && !!req.independent?.length && <fieldset>
              <legend>会话里的独立任务</legend>
              <p>勾选的任务可在开发期间使用原会话剩余额度。其余任务等正式交付后再继续。</p>
              {req.independent.map(node => <label key={node.id}>
                <input type="checkbox" checked={selectedIds.includes(node.id)}
                  onChange={e => selectIndependent(e.target.checked ? [...selectedIds, node.id] : selectedIds.filter(id => id !== node.id))}/>
                {node.goal}
              </label>)}
            </fieldset>}
            {staged && <StageEditor previous={run} value={policy} change={setPolicy}/>}
            {!version && selectedTemplate === 'standard' && (
              <>
                <label>
                  <input type="checkbox" checked={approval || !!stagePolicy?.origin} disabled={!!stagePolicy?.origin} onChange={(e) => setApproval(e.target.checked)} />
                  {fullMeeting ? '需求会议结束后等我确认' : '需求基线生成后等我确认'}
                </label>
                {!useRepo && (
                  <label>
                    <input type="checkbox" checked={fullMeeting} onChange={(e) => setFullMeeting(e.target.checked)} />
                    启用完整三席需求辩论（高消耗；默认精简为原文基线/单次收敛，省 60%+ 前置 Token）
                  </label>
                )}
              </>
            )}
          </>
        )}
        {action === 'approve' && activeRunStatus === 'awaiting_prd_approval' && (
          <p>
            将批准第 {gate?.round} 轮需求{gate?.prdHash ? ' · ' + gate.prdHash.slice(0, 12) : ''}
            。如有待核对的条目，请填写批准理由。
          </p>
        )}
        {needsReason && <p className="alert">需求有待核对的条目，请说明继续开发的理由，或返回提交修订意见。</p>}
        {action === 'ask' && (
          <p>
            将当前问题、最近的对话、需求和运行摘要发送给{' '}
            <strong>{modelSummary || '已配置的需求分析模型'}</strong>
            。主管只给建议，无法在这里执行命令或改变项目。
          </p>
        )}
        {action === 'pause' && <p>在安全检查点暂停。补充要求保留在本次会话里，暂停后可选择返工起点。</p>}
        {action === 'stop' && <p>停止本次运行，保留已有记录。</p>}
        {action === 'retry' && (
          <>
            {legacy && (
              <label className="repairFlow">
                <input type="checkbox" checked={repair} onChange={(e) => setRepair(e.target.checked)} />
                <span>切换到已有仓库流程
                  <small>旧版套用了网页项目流程。切换后执行仓库测试和独立审查，交付候选分支，跳过独立网页验收。保留原流程记录。</small>
                </span>
              </label>
            )}
            <label>
              从哪一步重新开始
              <select value={target} onChange={(e) => setTarget(e.target.value)}>
                {choices.map((n) => (
                  <option key={n} value={n}>
                    {useRepositoryDefaults && n === 'api_test' ? '仓库测试' : graph?.find((node) => node.id === n)?.title ?? stageLabel(n)}
                  </option>
                ))}
              </select>
            </label>
            <p>
              {target
                ? '以下步骤需重新执行，相关审批和结果将失效。'
                : '当前没有可用的已执行节点，请在工作台检查运行记录。'}
            </p>
            {target && (
              <pre aria-label="影响范围">{impact?.error ?? impact?.nodes?.join(' → ') ?? '正在核对流程…'}</pre>
            )}
            {target === 'meeting' && (
              <p>补充意见留空且沿用原模型时，有完整提案和评审记录就从主持人汇总继续。填写新意见会重新召开会议。</p>
            )}
          </>
        )}
        {canEdit && (
          <textarea
            aria-label="补充意见"
            value={edited}
            onChange={(e) => setEdited(e.target.value)}
            maxLength={4000}
            placeholder={needsReason ? '填写批准理由' : action === 'approve' ? '可填写批准理由' : '填写本次修改要求'}
          />
        )}
        {action === 'iterate' && <p>沿用已验证的交付版本，新建一轮运行，保留历史结果。</p>}
        {editablePlan && (
          <div className="planConfirm">
            <div className="planChoice"><strong>本轮配置</strong><WorkflowControls {...controls} repository={action === 'start' ? useRepo : repositoryRetry} /></div>
            <PlanDetail {...selection} catalog={controls.catalog} repository={action === 'start' ? useRepo : repositoryRetry} />
          </div>
        )}
        {!editablePlan && model && action !== 'ask' && (
          <p className="planHint">沿用本轮配置 · {planTitle(run?.modelSelection)}</p>
        )}
        {['resume','retry'].includes(action) && (run?.modelSelection?.executor === 'native'
          || Object.values(run?.modelSelection?.nodes ?? {}).some(n => n.executor === 'native')) && (
          <p className="planHint">原生会话仅在执行期间保留。继续时会从检查点重建任务，返工会重新调用所选模型。请先核对已保存的变更和用量。</p>
        )}
        {stale ? (
          <p className="alert">项目或审批已变化，请返回重新选择。</p>
        ) : (
          model && (
            <p className="consent">
              确认将授权本次{action === 'ask' ? '咨询' : '操作及后续工作流'}使用配置的模型，可能产生费用。
            </p>
          )
        )}
        <div className="end">
          <button className="minor" disabled={busy} onClick={dismiss}>
            取消
          </button>
          <button
            className="primary"
            disabled={
              busy ||
              stale ||
              (editablePlan && !selection.plan) ||
              (action==='start'&&Boolean(req.proposalId)&&!text) ||
              (action==='start' && Boolean(stageWarning(stagePolicy))) ||
              (action === 'retry' && !impact?.nodes?.length) ||
              (needsReason && !text) ||
              (['decision', 'revise', 'iterate'].includes(action) && !text) ||
              (canEdit && text.length > 4000)
            }
            onClick={() => perform(dispatch)}
          >
            {busy ? '处理中…' : (model ? '授权并' : '确认') + names[action]}
          </button>
        </div>
      </section>
    </div>
  );
}

export function RunTools({ open, studio }: { open: (a: Intent) => void; studio: () => void }) {
  const { activeRunStatus: status, currentRun: run, isRunActive, automatic, awaiting } = useRunContext();
  if (!run)
    return (
      <button className="primary" onClick={() => open('start')}>
        <Play />
        开始开发
      </button>
    );
  return (
    <>
      {isRunActive && status === 'running' && (
        <button disabled={run.pauseRequested} onClick={() => open('pause')}>
          <CirclePause />
          {run.pauseRequested ? '等待暂停' : '暂停'}
        </button>
      )}
      {isRunActive && automatic?.canRequestStop && (
        <button onClick={() => open('stop')}>
          <Square />
          停止
        </button>
      )}
      {awaiting && (
        <button className="primary" onClick={() => open('approve')}>
          <Check />
          批准继续
        </button>
      )}
      {['paused', 'interrupted_recoverable'].includes(status) && (
        <button className="primary" onClick={() => open('resume')}>
          <Play />
          继续运行
        </button>
      )}
      {['paused', 'failed', 'stopped', 'interrupted', 'interrupted_recoverable'].includes(status) && (
        <button onClick={() => open('retry')}>
          <RotateCcw />
          返工
        </button>
      )}
      {automatic?.canIterate && (
        <button className="primary" onClick={() => open('iterate')}>
          继续迭代
        </button>
      )}
      <button onClick={studio}>
        <ListChecks />
        查看详情
      </button>
      {automatic?.downloadReady && (
        <a
          href={
            '/api/projects/' +
            encodeURIComponent(run.projectId) +
            '/runs/' +
            encodeURIComponent(run.id) +
            '/automatic-delivery/download'
          }
          download
        >
          下载交付包
        </a>
      )}
    </>
  );
}

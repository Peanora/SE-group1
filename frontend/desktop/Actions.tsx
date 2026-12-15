import { useState, useEffect } from 'react';
import { Check, CirclePause, Play, RotateCcw, Square, X, ListChecks } from 'lucide-react';
import { useRunContext } from '../studio/RunContext';
import { studioApi } from '../studio/api';
import { desktop, reason, stageLabel, stages } from './bridge';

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
};
type Props = {
  req: Request;
  dir?: string;
  template: 'standard' | 'fast';
  busy: boolean;
  dismiss: () => void;
  perform: (fn: () => Promise<void>) => void;
  ask: (text: string) => Promise<void>;
  done: (text: string, runId?: string) => Promise<void>;
};

export function Control({ req, dir, template, busy, dismiss, perform, ask, done }: Props) {
  const { project, currentRun: run, automatic: ad, activeRunStatus } = useRunContext();
  const [approval, setApproval] = useState(true);
  const [readiness, ready] = useState<string>('');
  useEffect(() => {
    if (req.action !== 'start') return;
    studioApi
      .health()
      .then(({ agenticDelivery: data }) => {
        const missing = [];
        if (data?.modelConfigured === false) missing.push('请先在「模型设置」中配置服务并绑定开发角色。');
        if (data?.ready === false && !data.sandboxConfigured)
          missing.push('未检测到执行沙箱，请检查本机 Codex 或 EXECUTION_SANDBOX_EXE。');
        ready(missing.join(' '));
      })
      .catch((e) => ready(reason(e)));
  }, [req.action]);
  const [useRepo, setUseRepo] = useState(Boolean(dir));
  const [edited, setEdited] = useState(req.text);
  const action = req.action;
  const graph = run?.workflowGraph?.nodes;
  const nodes = graph?.length ? graph.filter((n) => n.enabled).map((n) => n.id) : stages.map((s) => s[0]);
  const traces = run?.nodeTraces ?? ad?.nodeTraces;
  const enabled = nodes.filter(
    (id) =>
      !['pending', 'skipped'].includes(
        traces?.[id]?.status ?? run?.stages?.find((s) => s.id === id)?.status ?? 'pending',
      ),
  );
  const [target, setTarget] = useState(() =>
    req.text && enabled.includes('meeting')
      ? 'meeting'
      : (enabled.find((id) => traces?.[id]?.status === 'failed') ?? enabled.at(-1) ?? ''),
  );
  const [scope, setScope] = useState<{ target: string; nodes?: string[]; error?: string }>();
  useEffect(() => {
    if (action !== 'retry' || !target) return;
    let live = true;
    desktop<string[]>('impact', { projectId: req.projectId, runId: req.runId, target }).then(
      (nodes) => {
        if (live) setScope({ target, nodes });
      },
      (e) => {
        if (live) setScope({ target, error: reason(e) });
      },
    );
    return () => {
      live = false;
    };
  }, [action, target, req.projectId, req.runId]);
  const impact = scope?.target === target ? scope : undefined;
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
      const repo = useRepo && dir ? (await studioApi.inspectGitRepo(dir)).repo : null;
      const { run: created } = await studioApi.startRun(pid, {
        expectedSourceRevision: project.sourceVersion?.revision ?? project.currentSourceRevision,
        expectedSourceGeneration: project.sourceVersion?.generation ?? project.sourceGeneration,
        modelUsageConfirmed: true,
        workflowTemplate: template,
        requirePrdApproval: template === 'standard' && approval,
        ...(repo
          ? { executionMode: 'brownfield', targetRepoPath: repo.repoPath, sourceCommit: repo.sourceCommit }
          : {}),
      });
      resultId = created.id;
    } else if (run) {
      const id = run.id;
      if (action === 'iterate') resultId = (await studioApi.iterateDelivery(pid, id, text, template)).run.id;
      if (action === 'pause') await studioApi.pauseRun(pid, id);
      if (action === 'resume') await studioApi.resumeRun(pid, id);
      if (action === 'stop') await studioApi.stopAutomatic(pid, id);
      if (action === 'retry')
        await studioApi.retryNode(pid, id, { nodeId: target, feedback: text, modelUsageConfirmed: true });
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
    const suffix =
      action === 'pause' ? '。等待检查点暂停后可提交返工。' : action === 'retry' ? ' · ' + stageLabel(target) : '';
    await done(
      '已提交' +
        names[action].replace(/^提交/, '') +
        suffix +
        (canEdit && text && text !== req.text ? '\n' + text : ''),
      resultId,
    );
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
          <button disabled={busy} aria-label="取消" onClick={dismiss}>
            <X />
          </button>
        </div>
        {action === 'start' && (
          <>
            <p>按{template === 'fast' ? '快速' : '标准'}流程执行以下需求。</p>
            <pre>{source}</pre>
            {readiness && <p className="alert">{readiness}</p>}
            {dir && (
              <label>
                <input type="checkbox" checked={useRepo} onChange={(e) => setUseRepo(e.target.checked)} />
                基于这个 Git 仓库的提交开发，使用独立工作树
                <br />
                {dir}
              </label>
            )}
            {template === 'standard' && (
              <label>
                <input type="checkbox" checked={approval} onChange={(e) => setApproval(e.target.checked)} />
                需求会议结束后等我确认
              </label>
            )}
          </>
        )}
        {action === 'approve' && activeRunStatus === 'awaiting_prd_approval' && (
          <p>
            将批准第 {gate?.round} 轮需求{gate?.prdHash ? ' · ' + gate.prdHash.slice(0, 12) : ''}
            。如有待核对的条目，请填写批准理由。
          </p>
        )}
        {action === 'ask' && (
          <p>
            将当前问题、最近的对话、需求和运行摘要发送给已配置的需求分析模型。主管只给建议，无法在这里执行命令或改变项目。
          </p>
        )}
        {action === 'pause' && <p>在安全检查点暂停。补充要求保留在本次会话里，暂停后可选择返工起点。</p>}
        {action === 'stop' && <p>停止本次运行，保留已有记录。</p>}
        {action === 'retry' && (
          <>
            <label>
              从哪一步重新开始
              <select value={target} onChange={(e) => setTarget(e.target.value)}>
                {enabled.map((n) => (
                  <option key={n} value={n}>
                    {graph?.find((node) => node.id === n)?.title ?? stageLabel(n)}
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
          </>
        )}
        {canEdit && (
          <textarea
            aria-label="补充意见"
            value={edited}
            onChange={(e) => setEdited(e.target.value)}
            maxLength={4000}
            placeholder={action === 'approve' ? '可填写批准理由' : '填写本次修改要求'}
          />
        )}
        {action === 'iterate' && <p>沿用已验证的交付版本，新建一轮运行，保留历史结果。</p>}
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
              (action === 'retry' && !impact?.nodes?.length) ||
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
        <button onClick={() => open('pause')}>
          <CirclePause />
          暂停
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

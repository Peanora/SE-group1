import { ArrowUpRight, CheckCircle2, GitFork, LoaderCircle, RefreshCw } from 'lucide-react';
import { labels, stageLabel } from '../bridge';
import type { AgentTurn } from './session';

type Props = {
  turn: AgentTurn;
  disabled: boolean;
  open: () => void;
  refresh: () => void;
};

export function Development({ turn, disabled, open, refresh }: Props) {
  const { proposal, workflow, invalidated } = turn;
  if (!proposal) return null;
  const { runId } = proposal;
  const report = workflow?.report;
  const verified = Boolean(report?.verified && !invalidated);
  const running = report && ['queued', 'pending', 'running', 'pausing', 'stopping', 'starting', 'resuming'].includes(report.status);
  const enabled = report?.nodes ?? [];
  const passed = enabled.filter((n) => n.status === 'passed').length;
  const phase = report?.phase;
  const statusText = invalidated
    ? '状态已变化'
    : verified
      ? '已完成并验收通过'
      : report
        ? labels[report.status] || report.status
        : runId
          ? '已转入后台执行'
          : '待启动工程开发';

  return (
    <div className="devCompactCard" aria-label="工程执行状态">
      <div className="devCompactMain">
        <span className={`devCompactIcon${running ? ' isRunning' : verified ? ' isDone' : ''}`}>
          {running ? <LoaderCircle className="agentSpin" /> : verified ? <CheckCircle2 /> : <GitFork />}
        </span>
        <div className="devCompactMeta">
          <strong>
            {statusText}
            {enabled.length > 0 ? ` · ${passed}/${enabled.length}` : ''}
            {phase && !verified && running ? ` · ${stageLabel(phase)}` : ''}
          </strong>
          {report?.message && <small>{report.message}</small>}
        </div>
        <div className="devCompactActions">
          <button type="button" className="minor" disabled={disabled || (!runId && turn.disconnected)} onClick={open}>
            <span>{runId ? '查看编排' : '启动开发'}</span>
            <ArrowUpRight />
          </button>
          {runId && (
            <button type="button" className="devCompactRefresh" disabled={disabled} onClick={refresh} title="刷新状态">
              <RefreshCw />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

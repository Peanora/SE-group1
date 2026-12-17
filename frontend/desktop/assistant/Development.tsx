import { ArrowUpRight, GitFork, RefreshCw } from 'lucide-react';
import { labels, stageLabel, stageState } from '../bridge';
import type { AgentTurn, DevelopmentWork } from './session';

const checks: Record<string, string> = {
  http: '接口',
  browserSuite: '浏览器',
  contractSuite: '合同',
};
const executors = {
  managed: 'Taskflow 托管',
  native: '原生 Agent',
  mixed: '含原生 Agent',
};
type Report = NonNullable<NonNullable<AgentTurn['workflow']>['report']>;
const categories: Record<string, string> = {
  code_defect: '应用缺陷',
  verification_gap: '验收缺口',
};

type Props = {
  turn: AgentTurn;
  disabled: boolean;
  open: () => void;
  refresh: () => void;
};

function WorkList({ work, previous = false }: { work: DevelopmentWork; previous?: boolean }) {
  return (
    <details className="developmentWork">
      <summary>
        {previous ? '返工前的研发分工' : '研发分工'}　{work.passed}/{work.total} 项通过
        {!!work.parallelBatches && ` · ${work.parallelBatches} 个并行批次有记录`}
      </summary>
      {previous && <p>这些提交属于返工前的版本。请在节点与验收记录中核对当前版本。</p>}
      {work.tasks.map((task) => (
        <div key={task.id} className="developmentTask">
          <strong>
            {task.id}　{task.title}
          </strong>
          <span>{task.status ? labels[task.status] || task.status : '待回传'}</span>
          <small>
            {task.after.length ? '依赖 ' + task.after.join('、') : '无前置任务'}
            {task.batch && ' · 并行批次 ' + task.batch}
            {task.commit && <span title={task.commit}> · 提交 {task.commit.slice(0, 8)}</span>}
          </small>
        </div>
      ))}
      {work.tasks.length < work.total && <p>其余任务请在开发流程中查看。</p>}
    </details>
  );
}

function PriorBatches({ batches }: { batches: NonNullable<Report['priorBatches']> }) {
  return (
    <details className="developmentHistory">
      <summary>返工前的并行开发　{batches.length} 个批次</summary>
      {batches.map((batch) => (
        <div className="developmentTask" key={batch.id}>
          <strong>{batch.tasks.join('、')}</strong>
          <span title={batch.commit}>提交 {batch.commit.slice(0, 8)}</span>
          <small>并行批次 {batch.id}</small>
        </div>
      ))}
    </details>
  );
}

function Attempt({ attempt }: { attempt: NonNullable<Report['lastAttempt']> }) {
  return (
    <div className="developmentAttempt">
      <div className="developmentLine">
        <strong title={attempt.commit}>最近候选 {attempt.commit.slice(0, 8)}</strong>
        {attempt.checks.map((c) => (
          <span key={c.id}>
            {checks[c.id] || c.id}{' '}
            {c.skipped === true ? '已跳过' : `${c.passed ?? '?'} 通过 · ${c.failed ?? '?'} 失败`}
            {!!c.notRun && ` · ${c.notRun} 未运行`}
          </span>
        ))}
      </div>
      {!!attempt.count && (
        <details>
          <summary>评审阻塞　{attempt.count} 项</summary>
          {attempt.blockers.map((issue, i) => (
            <div key={i} className="developmentWarning">
              {categories[issue.category] || '待核对'}　{issue.title}
            </div>
          ))}
          {attempt.count > attempt.blockers.length && <p>其余问题请在开发流程中查看。</p>}
        </details>
      )}
    </div>
  );
}

export function Development({ turn, disabled, open, refresh }: Props) {
  const { proposal, workflow, invalidated } = turn;
  if (!proposal) return null;
  const { runId, request } = proposal;
  const report = workflow?.report;
  const work = report?.work;
  const verified = report?.verified && !invalidated;
  const state = invalidated
    ? '验收已变化'
    : verified
      ? '已核对交付'
      : report?.status === 'completed'
        ? '未通过交付核对'
        : report && (labels[report.status] || report.status);
  const version = report?.version || (report?.template === 'fast' ? '快速流程' : '标准流程');
  const phase = report?.phase;
  const enabled = report?.nodes ?? [];
  const passed = enabled.filter((n) => n.status === 'passed').length;
  const edition = report?.archive || report?.commit;
  return (
    <section className="agentProposal development" aria-label="软件工作流">
      {!!turn.developments?.length && <details>
        <summary>此前工程 · {turn.developments.length}</summary>
        {turn.developments.map(({ workflow: item, proposal: prior }) => <div key={item.nodeId}>
          <strong>{item.nodeId} · {item.report?.verified ? '已核对交付' : '需重新核对'}</strong>
          <p>{item.report?.message} · {item.report?.archive ?? item.report?.commit}</p>
          <small>运行 {prior.runId} · 调用 {item.report?.calls ?? '未提供'}</small>
        </div>)}
      </details>}
      {!!workflow?.nodeId && <strong>工程节点 · {workflow.nodeId}</strong>}
      {!!workflow?.releaseInputs?.length && <details>
        <summary>引用的正式交付文件 · {workflow.releaseInputs.length}</summary>
        {workflow.releaseInputs.map((input, i) => <p key={i} title={'交付包 ' + input.archive + ' / 文本 ' + input.hash}>
          {input.nodeId} · {input.path} · {input.archive.slice(0, 12)}
        </p>)}
      </details>}
      {report?.coordination && <p>
        已验 {report.coordination.stable ?? '暂无'} · 待验 {report.coordination.candidate ?? '暂无'}
        {' · '}执行中 {report.coordination.current.length} 项 · 未解决 {report.coordination.blockers.length} 项
      </p>}
      {workflow?.backgroundStarted && <p>{workflow.backgroundFinished ? '独立任务已调度' : '原会话中的独立工作正在进行'}</p>}
      {report && (
        <>
          <div className="developmentLine">
            <GitFork />
            <strong>{version}</strong>
            <span>{state}</span>
            {enabled.length > 0 && (
              <span>
                {passed}/{enabled.length} 节点通过
              </span>
            )}
            {phase && !verified && <span>{stageLabel(phase)}</span>}
          </div>
          {enabled.length > 0 && (
            <div className="developmentTrack" aria-label="工作流进度">
              {enabled.map((n) => {
                const status = stageState(n.id, phase ?? '', report.status, n.status);
                return (
                  <span key={n.id} data-stage={status} title={n.title + ' · ' + (labels[status] || status)} />
                );
              })}
            </div>
          )}
          {report.strategy && report.strategy.mode !== 'configured' && <p>实际分工 · {report.strategy.reason}</p>}
          {report.recentDecisions?.map((d, i) => <p key={i}>第 {d.round} 轮 · {d.reason}</p>)}
          {report.warnings?.map((message, i) => (
            <p className="developmentWarning" key={i}>
              {message}
            </p>
          ))}
          {report.lastAttempt && <Attempt attempt={report.lastAttempt} />}
          {work && (!workflow?.previousWork || work.tasks.some((task) => task.status)) && (
            <WorkList work={work} />
          )}
          {report.priorBatches?.length ? (
            <PriorBatches batches={report.priorBatches} />
          ) : workflow?.previousWork ? (
            <WorkList work={workflow.previousWork} previous />
          ) : null}
          <details>
            <summary>节点与验收记录</summary>
            {report.executor && <p>工作流执行配置　{executors[report.executor]}</p>}
            {enabled.map((n) => {
              const status = stageState(n.id, phase ?? '', report.status, n.status);
              return (
                <div className="developmentRow" key={n.id}>
                  <span>{n.title || stageLabel(n.id)}</span>
                  <span>
                    {n.attempt > 1 ? '第 ' + n.attempt + ' 次 · ' : ''}
                    {labels[status] || status}
                  </span>
                </div>
              );
            })}
            {report.checks?.map((c) => (
              <p key={c.id} title={c.cases?.join('\n')}>
                {checks[c.id] || c.id}　通过 {c.passed ?? '未知'} · 失败 {c.failed ?? '未知'}
                {c.skipped === true && ' · 整组跳过'}
                {typeof c.skipped === 'number' && ' · 跳过 ' + c.skipped}
                {c.notRun != null && ' · 未运行 ' + c.notRun}
              </p>
            ))}
            {report.coldStart != null && <p>冷启动检查　{report.coldStart ? '通过' : '未通过'}</p>}
            {!!report.attempts?.length && <p>记录了 {report.attempts.length} 轮开发与验收尝试</p>}
            {report.calls != null && (
              <p>
                研发流程记录了 {report.calls} 次调用尝试
                {!!report.unknownUsageCalls && `，其中 ${report.unknownUsageCalls} 次用量未知`}
              </p>
            )}
            <p>运行　{runId}</p>
            {report.inputTokens != null && <p>已知输入　{report.inputTokens.toLocaleString()} token
              {report.cachedInputTokens != null && '，其中缓存命中 ' + report.cachedInputTokens.toLocaleString()}</p>}
            {report.windows && <>
              <p>上下文控制　{report.windows.measured} 次测量中有 {report.windows.compacted} 次压缩，
                平台估算共删减 {report.windows.estimatedRemoved.toLocaleString()} token。
                消息与工具定义的单次峰值约 {report.windows.peakEstimate.toLocaleString()} token。</p>
              {report.windows.peakReported != null && <p>对应的 {report.windows.reported} 条服务回执中，
                实际输入峰值为 {report.windows.peakReported.toLocaleString()} token。用量以服务回执为准。</p>}
              <p>已过滤 {report.windows.invalidated} 条失效记录、{report.windows.duplicates} 条重复记录
                {report.windows.overlapLines ? '和 ' + report.windows.overlapLines.toLocaleString() + ' 行重叠代码' : ''}。</p>
            </>}
            {report.revision && <p>需求版本　{report.revision}</p>}
            {report.graphHash && <p>工作流摘要　{report.graphHash}</p>}
            {verified && edition && (
              <p>
                {report.archive ? '交付包 SHA-256' : '候选提交'}　{edition}
              </p>
            )}
          </details>
        </>
      )}
      {runId ? (
        <details>
          <summary>原开发提案</summary>
          <p>{request}</p>
          {!report && <small>已关联开发记录　{runId}</small>}
        </details>
      ) : (
        <p>{request}</p>
      )}
      {!!workflow?.sources.length && <p>引用成果　{workflow.sources.map((f) => f.path).join('、')}</p>}
      {!runId && workflow?.recommended && (
        <p>
          Agent 建议选用 {workflow.recommended.tag} · {workflow.recommended.label}
          ，请在开发工作流中核对并选择。
        </p>
      )}
      <div className="developmentLine">
        <button disabled={disabled || (!runId && turn.disconnected)} onClick={open}>
          {!runId && <GitFork />}
          {runId ? '打开开发流程' : '核对开发方案'}
          <ArrowUpRight />
        </button>
        {(report || workflow?.ticket) && (
          <button disabled={disabled} onClick={refresh} title="只读取已保存的记录，不调用模型">
            <RefreshCw />
            更新记录
          </button>
        )}
      </div>
    </section>
  );
}

import {
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  CirclePause,
  Hand,
  LoaderCircle,
  Pause,
  Play,
  Square,
} from 'lucide-react';
import { Gate, gates, Delivery } from './Actions';
import { useState } from 'react';
import { DependencyMap } from './DependencyMap';
import { bindingText, formats, running, states, type Context, type Ticket } from './types';

const statusIcon: Record<string, typeof Circle> = {
  completed: CircleCheck,
  waiting: Hand,
  running: LoaderCircle,
  failed: CircleAlert,
  interrupted: CirclePause,
};
type Props = {
  ctx: Context;
  active: string;
  inspect: (id: string) => void;
  openFile: (id: string) => void;
  revise: (t?: Ticket) => void;
  reconfigure: () => void;
};

export function Progress({ ctx, active, inspect, openFile, revise, reconfigure }: Props) {
  const { job, busy, act } = ctx;
  const gate = gates(job);
  const [map, showMap] = useState(false);
  const failures = job.tasks.filter((t) => t.status === 'failed');
  const latest = job.versions.at(-1);
  const editor = job.tasks.find((t) => t.id === 'editor');
  const isBusy = running(job.status);
  const completed = job.tasks.filter((t) => t.status === 'completed').length;
  return (
    <div className="mf-progress">
      <div className="mf-row mf-run">
        <span data-state={job.status}>{states[job.status]}</span>
        <div>
          {job.status === 'running' && (
            <button disabled={busy} onClick={() => act('pause')}>
              <Pause />
              暂停
            </button>
          )}
          {['paused', 'interrupted'].includes(job.status) && (
            <button className="mf-secondary" onClick={() => revise()}>
              <Play />
              继续
            </button>
          )}
          {['running', 'waiting', 'paused', 'pausing', 'interrupted'].includes(job.status) && (
            <button disabled={busy} onClick={() => act('stop')}>
              <Square />
              停止
            </button>
          )}
        </div>
      </div>
      <h1>
        {job.name}
        {job.route && <span>{formats[job.route.format]}</span>}
      </h1>
      <p className="mf-request">{job.request}</p>
      {job.route && <p className="mf-focus">{job.route.focus}</p>}
      {failures.map((t) => (
        <section key={t.id} className="mf-problem">
          <h3>{t.title}未通过</h3>
          {t.checks ? (
            <table className="mf-results">
              <thead>
                <tr>
                  <th>条件</th>
                  <th>预期</th>
                  <th>实测</th>
                </tr>
              </thead>
              <tbody>
                {t.checks.map((c, i) => (
                  <tr key={i} data-state={c.passed ? 'completed' : 'failed'}>
                    <td>{c.label}</td>
                    <td>{c.expected}</td>
                    <td>
                      {c.passed ? '满足' : '未满足'} · {c.actual}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p>{t.error}</p>
          )}
          <p>{t.recovery}</p>
          {!isBusy && (
            <div className="mf-actions">
              {t.checks && (
                <button className="mf-primary" disabled={busy} onClick={reconfigure}>
                  复制要求并重新配置
                </button>
              )}
              {t.recommended &&
                t.recommended !== t.id &&
                (!t.checks || job.tasks.some((x) => x.id === 'resolve' && x.kind === 'human')) && (
                  <button
                    className={t.checks ? 'mf-secondary' : 'mf-primary'}
                    onClick={() => revise(job.tasks.find((item) => item.id === t.recommended))}
                  >
                    退回{job.tasks.find((item) => item.id === t.recommended)?.title}
                  </button>
                )}
              {!(t.id === 'review' && t.recommended === 'editor') && !t.checks && (
                <button className="mf-secondary" onClick={() => revise(t)}>
                  处理此项
                </button>
              )}
              <button onClick={() => inspect(t.id)}>查看详情</button>
            </div>
          )}
        </section>
      ))}
      {job.status === 'waiting' && gate && (
        <Gate key={gate.challenge?.id} ctx={ctx} gate={gate} openFile={openFile} />
      )}
      {job.status === 'interrupted' && (
        <p className="mf-note">上次运行意外中断。已保存通过核验的结果，继续前可核对剩余请求。</p>
      )}
      {job.status === 'paused' && <p className="mf-note">已在检查点暂停。可以点开已完成的步骤，指定返工范围。</p>}
      {job.status === 'stopped' && <p className="mf-note">已停止。可以保留本次记录，从左侧发起新的创作。</p>}
      {job.status === 'completed' && latest && (
        <Delivery ctx={ctx} version={latest} rework={editor ? () => revise(editor) : undefined} />
      )}
      {!!job.versions.length && (job.status !== 'completed' || job.versions.length > 1) && (
        <details>
          <summary>查看历史作品</summary>
          {job.versions
            .slice(0, job.status === 'completed' ? -1 : undefined)
            .reverse()
            .map((v) => (
              <Delivery key={v.version} ctx={ctx} version={v} />
            ))}
        </details>
      )}
      <div className="mf-row mf-phase">
        <h3>协作过程</h3>
        <small>
          {completed} / {job.tasks.length} 项已通过
        </small>
        <div className="mf-mode">
          <button onClick={() => showMap(false)} aria-pressed={!map}>
            列表
          </button>
          <button onClick={() => showMap(true)} aria-pressed={map}>
            依赖图
          </button>
        </div>
      </div>
      {map ? (
        <DependencyMap {...{ tasks: job.tasks, active, inspect }} />
      ) : (
        <div className="mf-timeline">
          {job.tasks.map((t) => {
            const Icon = statusIcon[t.status] ?? Circle;
            const summary = t.evidence?.summary || t.error || t.reason || t.expected;
            return (
              <button
                key={t.id}
                className={active === t.id ? 'mf-step mf-selected' : 'mf-step'}
                data-state={t.status}
                onClick={() => inspect(t.id)}
                aria-label={t.title + ' · ' + states[t.status]}
              >
                <Icon className={t.status === 'running' ? 'spin' : ''} />
                <div>
                  <b>{t.title}</b>
                  <small>
                    {t.owner} · {t.binding ? bindingText(t.binding) : t.kind === 'human' ? '人工确认' : '本地处理'}
                  </small>
                  <p>{summary}</p>
                </div>
                <span>{states[t.status]}</span>
                <ChevronRight />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

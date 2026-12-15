import { useEffect, useState } from 'react';
import { ArrowLeft, ArrowUpRight, ChevronRight, FileSearch, History, ShieldCheck } from 'lucide-react';
import { reason } from '../bridge';
import {
  bindingText,
  clock,
  dateOf,
  nameOf,
  roleName,
  states,
  type Context,
  type Job,
  type Outcome,
  type RecordLine,
  type Ticket,
} from './types';

type Inspect = Pick<Context, 'send' | 'job'> & {
  openFile: (idOrPath: string) => void;
  inspect: (ticket: string) => void;
};
function Records({ rows, openFile }: { rows: RecordLine[]; openFile: Inspect['openFile'] }) {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(50);
  const visible = rows.filter((r) =>
    [r.title, r.source, r.year, r.quote, r.notice?.label, r.notice?.text]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  return (
    <div>
      <h3>记录与来源</h3>
      <input
        type="search"
        aria-label="搜索记录"
        placeholder="搜索题名、年份或摘录"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setLimit(50);
        }}
      />
      <small>{visible.length} 条匹配 · 最多预览 2,000 条记录</small>
      {visible.slice(0, limit).map((r) => (
        <div key={r.id} className="mf-record">
          <b>
            {r.year && r.year + ' · '}
            {r.title}
          </b>
          {r.match && <small>图像关联 · {r.match}</small>}
          {r.notice && (
            <div className="mf-note">
              {r.notice.label} · {r.notice.text}
            </div>
          )}
          {r.quote && <p>{r.quote}</p>}
          <button title={r.source} onClick={() => openFile(r.source)}>
            <FileSearch />
            <span>
              {nameOf(r.source)} {r.sheet} · 第 {r.row} 行
            </span>
          </button>
        </div>
      ))}
      {visible.length > limit && (
        <button className="mf-more" onClick={() => setLimit((n) => n + 50)}>
          继续查看
        </button>
      )}
    </div>
  );
}

function Result({ data, openFile }: { data: Outcome; openFile: Inspect['openFile'] }) {
  if (data.records) return <Records rows={data.records} openFile={openFile} />;
  if (data.items)
    return (
      <>
        {data.items.slice(0, 150).map((item) => (
          <button key={item.id} className="mf-file" onClick={() => openFile(item.source)}>
            <span>{item.title}</span>
            {item.conflict && <small>存在冲突</small>}
            <ArrowUpRight />
          </button>
        ))}
      </>
    );
  return (
    <details className="mf-json">
      <summary>查看结构化结果</summary>
      <pre>{data.text}</pre>
    </details>
  );
}

export function TaskDetail({
  send,
  job,
  ticket,
  inspect,
  openFile,
  retry,
}: Inspect & { ticket: Ticket; retry?: (ticket: Ticket) => void }) {
  const [outcome, set] = useState<Outcome>();
  const [error, fail] = useState('');
  useEffect(() => {
    let ok = true;
    set(undefined);
    fail('');
    if (ticket.evidence && !['scan', 'publish', 'compose'].includes(ticket.id)) {
      void send<Outcome>('outcome', { runId: job.id, ticket: ticket.id })
        .then((v) => ok && set(v))
        .catch((e) => ok && fail(reason(e)));
    }
    return () => {
      ok = false;
    };
  }, [job.id, ticket.id, ticket.evidence?.digest, send]);
  const proof = ticket.evidence;
  return (
    <div className="mf-detail">
      <button className="mf-back" onClick={() => inspect('')}>
        <ArrowLeft />
        运行总览
      </button>
      <h2>{ticket.title}</h2>
      <p>
        {ticket.owner} · {states[ticket.status]} {ticket.attempt > 0 && ' · 第 ' + ticket.attempt + ' 次'}
      </p>
      {proof && (
        <div className="mf-proof">
          <ShieldCheck />
          {proof.summary}
        </div>
      )}
      {ticket.error && (
        <div className="mf-note">
          {ticket.error} {ticket.recovery}
        </div>
      )}
      <dl>
        <dt>执行方式</dt>
        <dd>
          {ticket.binding ? bindingText(ticket.binding) : ticket.kind === 'human' ? '负责人确认' : '本地处理'}
        </dd>
        <dt>任务性质</dt>
        <dd>
          {ticket.kind === 'human' ? '人工决策' : ticket.kind === 'explore' ? '探索设计' : '确定性检查'} · 第{' '}
          {(ticket.depth ?? 0) + 1} 层
        </dd>
        <dt>调度原因</dt>
        <dd>{ticket.reason || '等待依赖结果'}</dd>
        {ticket.wave && (
          <>
            <dt>执行批次</dt>
            <dd>
              第 {ticket.wave} 批 · {job.tasks.filter((t) => t.wave === ticket.wave).length} 项
            </dd>
          </>
        )}
        <dt>输入</dt>
        <dd>
          {ticket.deps.length
            ? ticket.deps.map((d) => (
                <button className="mf-link" key={d} onClick={() => inspect(d)}>
                  {job.tasks.find((t) => t.id === d)?.title}
                  <ChevronRight />
                </button>
              ))
            : '所选文件夹'}
        </dd>
        <dt>交付物</dt>
        <dd>{ticket.expected}</dd>
        <dt>验收</dt>
        <dd>{ticket.verifier}</dd>
        <dt>权限</dt>
        <dd>{ticket.permission}</dd>
        <dt>返工</dt>
        <dd>{ticket.rollback}</dd>
        {ticket.note && (
          <>
            <dt>补充意见</dt>
            <dd>{ticket.note}</dd>
          </>
        )}
      </dl>
      {retry && (
        <button className="mf-secondary" onClick={() => retry(ticket)}>
          <History />
          {ticket.id === 'editor' ? '调整作品再生成' : '从这一步返工'}
        </button>
      )}
      {proof && (
        <details>
          <summary>核验凭据 · {clock(proof.time)}</summary>
          <code>输入 · {proof.input}</code>
          <code>输出 · {proof.output}</code>
          <code>凭据 · {proof.digest}</code>
        </details>
      )}
      {error && <p role="alert">{error}</p>}
      {outcome && <Result data={outcome} openFile={openFile} />}
    </div>
  );
}

function Usage({ job }: { job: Job }) {
  const all = job.calls;
  const count = all.reduce((s, c) => s + (c.inputTokens ?? 0) + (c.outputTokens ?? 0), 0);
  const uncertain = all.filter((c) => c.unknown).length;
  return (
    <div className="mf-usage">
      <h3>模型用量</h3>
      <div className="mf-row">
        <b>
          {all.length} / {job.budget} 次角色请求
        </b>
        <small>{job.budget ? count.toLocaleString() + ' 个已记录 token' : '全程本地'}</small>
      </div>
      {uncertain > 0 && <small>{uncertain} 次用量不完整，未知部分未计入</small>}
      {all.map((c, i) => (
        <div key={i} className="mf-usage-row">
          <b>
            {roleName(c.id)} · {states[c.status]}
          </b>
          <p>
            {[c.targetId, c.actualModel || c.model, c.executor === 'native' ? '原生 Agent' : '托管'].join(' · ')}
          </p>
          <small>
            {clock(c.started)} · 输入 {c.inputTokens ?? '未知'} · 输出 {c.outputTokens ?? '未知'}
          </small>
        </div>
      ))}
    </div>
  );
}

export function Overview({ job, openFile, inspect }: Pick<Inspect, 'job' | 'openFile' | 'inspect'>) {
  const stats = job.statistics;
  const route = job.route;
  return (
    <div className="mf-overview">
      {stats && (
        <>
          <h3>资料核对</h3>
          <div className="mf-stats">
            {[
              [stats.rows, '记录'],
              [stats.images, '可用图片'],
              [stats.matched, '有候选配图'],
              [stats.quotes, '有摘录'],
            ].map(([val, name]) => (
              <div key={name}>
                <b>{Number(val).toLocaleString()}</b>
                <small>{name}</small>
              </div>
            ))}
          </div>
          <button className="mf-link" onClick={() => inspect(stats.stage)}>
            核对原始记录
            <ArrowUpRight />
          </button>
          {!!stats.issues.length && (
            <details
              className="mf-issues"
              open={
                job.status === 'waiting' && job.tasks.some((t) => t.id === 'resolve' && t.status === 'waiting')
              }
            >
              <summary>{stats.issues.length} 项资料说明</summary>
              {stats.issues.slice(0, 90).map((i) => (
                <div key={i.id}>
                  <b>{i.title}</b>
                  {i.paths.slice(0, 4).map((p) => (
                    <button key={p} className="mf-link" title={p} onClick={() => openFile(p.split(' #')[0])}>
                      <span>{nameOf(p)}</span>
                      <ArrowUpRight />
                    </button>
                  ))}
                </div>
              ))}
            </details>
          )}
        </>
      )}
      {route?.profile && (
        <div className="mf-route">
          <h3>本轮如何分工</h3>
          <p>
            {job.tasks.find((t) => t.id === 'plan')?.binding ? '规划师选定' : '本地规则选定'} · 点击分析项查看依据
          </p>
          {[
            ['timeline', '按年分布', route.profile.years + ' 个年份'],
            ['numbers', '分组统计', route.profile.metrics + ' 个数值字段'],
            ['links', '原文线索', route.profile.quotes + ' 条文字资料'],
          ].map(([id, name, summary]) => {
            const exists = job.tasks.some((t) => t.id === id);
            const label = route.analyses.includes(id)
              ? exists
                ? summary
                : '已安排'
              : route.profile.available.includes(id)
                ? '本次未选'
                : '材料不足';
            return (
              <button key={id} disabled={!exists} className="mf-row" onClick={() => inspect(id)}>
                {name}
                <small>
                  {label}
                  {exists && <ChevronRight />}
                </small>
              </button>
            );
          })}
        </div>
      )}
      <Usage job={job} />
      <h3>运行信息</h3>
      <p>
        {job.width === 1 ? '顺序执行' : '最多 ' + job.width + ' 项并行'} · 开始于 {dateOf(job.created)}
      </p>
      <code>编号 · {job.id}</code>
      <code>输入 · {job.source}</code>
    </div>
  );
}

export function Activity({ job }: { job: Job }) {
  return (
    <div className="mf-log">
      {job.history.length > 0 && (
        <details>
          <summary>保留的历史结果 · {job.history.length}</summary>
          {job.history.map((item, i) => (
            <div key={i}>
              <b>
                {job.tasks.find((t) => t.id === item.id)?.title || item.id} · 第 {item.attempt} 次
              </b>
              <p>{item.error || item.evidence?.summary || item.note}</p>
              <code>{item.evidence?.digest}</code>
            </div>
          ))}
        </details>
      )}
      {[...job.events].reverse().map(({ id, type, time, message }, i) => (
        <div key={job.events.length - i} data-event={type}>
          <small>
            {clock(time)} · {id === 'router' ? '调度器' : job.tasks.find((t) => t.id === id)?.owner || id}
          </small>
          <p>{message}</p>
        </div>
      ))}
    </div>
  );
}

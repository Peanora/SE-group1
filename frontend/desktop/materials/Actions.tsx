import { useEffect, useState } from 'react';
import { Check, CircleAlert, Download, Eye, History, PenLine, ShieldCheck, X } from 'lucide-react';
import { reason } from '../bridge';
import {
  dateOf,
  humanSize,
  roleName,
  type Conflict,
  type Context,
  type Impact,
  type Outcome,
  type Ticket,
  type Version,
} from './types';

export function gates(job: Context['job']) {
  return job.tasks.find((t) => t.status === 'waiting');
}

function Thumbnail({ ctx, edition, version }: { ctx: Context; edition?: string; version?: number }) {
  const { send, act, job } = ctx;
  const [url, set] = useState('');
  const [error, fail] = useState('');
  useEffect(() => {
    let active = true;
    void send<string>('thumbnail', { runId: job.id, edition, version })
      .then((src) => active && set(src))
      .catch((e) => active && fail(reason(e)));
    return () => {
      active = false;
    };
  }, [job.id, send, edition, version]);
  if (error) return <p role="alert">{error}</p>;
  return (
    <button
      className="mf-thumb"
      aria-label={edition ? '查看方案 ' + edition : '查看版本 ' + version}
      disabled={!url || ctx.busy}
      onClick={() => act('preview', { edition, version })}
    >
      {url ? <img alt="浏览器实际预览" src={url} /> : <small>读取预览…</small>}
    </button>
  );
}

export function Gate({ ctx, gate, openFile }: { ctx: Context; gate: Ticket; openFile: (file: string) => void }) {
  const { job, send, busy, act } = ctx;
  const [choices, setChoices] = useState<Conflict[]>();
  const [resolutions, resolve] = useState<Record<string, string>>({});
  const [error, fail] = useState('');
  useEffect(() => {
    let ok = true;
    if (gate.id === 'resolve')
      void send<Conflict[]>('conflicts', { runId: job.id })
        .then((v) => ok && setChoices(v))
        .catch((e) => ok && fail(reason(e)));
    return () => {
      ok = false;
    };
  }, [gate.id, send, job.id]);
  const approve = (value: Record<string, unknown>) =>
    act('approve', { ...value, ticket: gate.id, challenge: gate.challenge?.id, confirmed: true });
  if (gate.id === 'choice')
    return (
      <section className="mf-gate">
        <h2>选一个方案进入验收</h2>
        <p>两个版本各自保存在独立目录里。选定后，工作台会打开作品、核对出处，再解压交付包复测。</p>
        <div className="mf-proposals">
          {job.candidates.map((c) => (
            <div key={c.id}>
              <Thumbnail ctx={ctx} edition={c.id} />
              <small>
                方案 {c.id} · {c.label}
              </small>
              <h3>{c.title}</h3>
              <p>{c.id === 'A' ? '从精选内容开始，逐层展开。' : '先看索引，再按记录回到细节。'}</p>
              <div className="mf-row">
                <button className="mf-secondary" disabled={busy} onClick={() => act('preview', { edition: c.id })}>
                  <Eye />
                  预览 {c.id}
                </button>
                <button className="mf-link" disabled={busy} onClick={() => approve({ edition: c.id })}>
                  选用 {c.id}
                  <Check />
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>
    );
  const problems = job.statistics?.issues.filter((i) => !i.image && i.kind !== 'reference') ?? [];
  return (
    <section className="mf-gate">
      <h2>
        <CircleAlert />
        有几处资料需要你判断
      </h2>
      {problems.slice(0, 8).map((p) => (
        <p key={p.id}>{p.title}</p>
      ))}
      <p>缺失内容不补写，冲突年份保留为待核。遇到同图异名，可以指定可信来源，也可以先把它们移出展示。</p>
      {choices?.map(({ id, choices: options }) => (
        <div className="mf-conflict" key={id}>
          <button title="查看原图" onClick={() => openFile(options[0].id)}>
            <Eye />
            {[...new Set(options.map((o) => o.title))].join(' / ')}
          </button>
          <select
            aria-label={'图片来源 ' + options[0].title}
            value={resolutions[id] ?? ''}
            onChange={(e) => {
              const next = { ...resolutions };
              if (e.target.value) next[id] = e.target.value;
              else delete next[id];
              resolve(next);
            }}
          >
            <option value="">暂不展示这张图</option>
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.path}
              </option>
            ))}
          </select>
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
      <button className="mf-primary" disabled={busy || !choices} onClick={() => approve({ resolutions })}>
        确认范围并继续
      </button>
    </section>
  );
}

export function Delivery({ ctx, version, rework }: { ctx: Context; version: Version; rework?: () => void }) {
  const { act, busy } = ctx;
  return (
    <section className="mf-delivery">
      <div className="mf-row">
        <span>
          <ShieldCheck />
          解包复验通过
        </span>
        <small>
          版本 {version.version} · {dateOf(version.time)}
        </small>
      </div>
      <Thumbnail ctx={ctx} version={version.version} />
      <h2>{version.title}</h2>
      <p>{version.replay.summary}</p>
      <div className="mf-actions">
        <button
          className="mf-primary"
          disabled={busy}
          onClick={() => act('preview', { version: version.version })}
        >
          <Eye />
          打开作品
        </button>
        <button
          className="mf-secondary"
          disabled={busy}
          onClick={() => act('export', { version: version.version })}
        >
          <Download />
          导出 ZIP · {humanSize(version.size)}
        </button>
        {rework && (
          <button disabled={busy} onClick={rework}>
            <PenLine />
            调整作品
          </button>
        )}
      </div>
      <details>
        <summary>本版核验信息</summary>
        <p>
          方案 {version.edition} · 浏览器 {version.replay.engine} · 宽度 {version.replay.widths.join(' / ')} px
        </p>
        <code>SHA-256 · {version.hash}</code>
      </details>
    </section>
  );
}

export function Revision({ ctx, ticket, close }: { ctx: Context; ticket?: Ticket; close: () => void }) {
  const { job, act, send, busy } = ctx;
  const [note, setNote] = useState(
    job.tasks.find((t) => t.status === 'failed' && t.recommended === ticket?.id && t.id !== ticket?.id)?.error ??
      '',
  );
  const [title, setTitle] = useState('');
  const [theme, setTheme] = useState('');
  const [cover, setCover] = useState('');
  const [data, setData] = useState<Outcome>();
  const [impact, setImpact] = useState<Impact>();
  const [local, localOnly] = useState(false);
  const [error, fail] = useState('');
  useEffect(() => {
    let ok = true;
    const load = async () => {
      const impact = await send<Impact>('impact', { runId: job.id, ticket: ticket?.id });
      if (ticket?.id === 'editor') {
        const rows = await send<Outcome>('outcome', { runId: job.id, ticket: 'curate' });
        if (ok) setData(rows);
      }
      if (ok) setImpact(impact);
    };
    void load().catch((e) => ok && fail(reason(e)));
    return () => {
      ok = false;
    };
  }, [ticket?.id, send, job.id]);
  const submit = () => {
    act(ticket ? 'retry' : 'resume', {
      ticket: ticket?.id,
      note,
      title,
      theme,
      cover,
      local,
      confirmed: true,
      grant: local ? 0 : impact?.grant,
    });
    close();
  };
  const extra = local ? 0 : impact?.grant;
  return (
    <div className="mf-overlay">
      <div className="mf-modal" role="dialog" aria-modal="true" aria-label="确认调整">
        <div className="mf-row">
          <h2>{ticket ? '调整 · ' + ticket.title : '从上次进度继续'}</h2>
          <button aria-label="关闭" onClick={close}>
            <X />
          </button>
        </div>
        {error && <p role="alert">{error}</p>}
        {ticket?.id === 'editor' && (
          <>
            <label>
              作品标题
              <input
                placeholder="沿用编辑结果"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={48}
              />
            </label>
            <label>
              配色
              <select value={theme} onChange={(e) => setTheme(e.target.value)}>
                <option value="">沿用设计</option>
                <option value="jade">青绿水墨</option>
                <option value="cobalt">简洁蓝白</option>
                <option value="plum">绛紫暖纸</option>
              </select>
            </label>
            {data?.records?.some((r) => r.image) && (
              <label>
                开篇配图
                <select value={cover} onChange={(e) => setCover(e.target.value)}>
                  <option value="">由编辑选择</option>
                  {data.records
                    .filter((r) => r.image)
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.year} {r.title}
                      </option>
                    ))}
                </select>
              </label>
            )}
          </>
        )}
        {ticket && (
          <label>
            补充意见
            <textarea
              rows={3}
              placeholder="模型可根据意见修改。本地步骤保留意见并按规则重做。"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={1000}
            />
          </label>
        )}
        {impact && (
          <>
            <p>
              将{ticket ? '重做' : '继续'} {impact.names.length} 项，已交付的版本保留。
            </p>
            <small>{impact.names.join('、')}</small>
            {impact.remaining.length > 0 && (
              <div className="mf-note">
                <p>涉及模型角色 · {impact.remaining.map(roleName).join('、')}</p>
                <label>
                  <input type="checkbox" checked={local} onChange={(e) => localOnly(e.target.checked)} />
                  后续步骤只用本地处理
                </label>
              </div>
            )}
          </>
        )}
        <div className="mf-actions">
          <button onClick={close}>取消</button>
          <button className="mf-primary" disabled={busy || !impact} onClick={submit}>
            <History />
            {extra ? '确认追加 ' + extra + ' 次角色请求' : ticket ? '确认返工' : '继续执行'}
          </button>
        </div>
      </div>
    </div>
  );
}

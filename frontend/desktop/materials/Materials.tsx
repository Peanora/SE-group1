import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ClipboardList,
  FolderOpen,
  LibraryBig,
  LoaderCircle,
  Moon,
  PanelRight,
  Plus,
  RefreshCw,
  Sun,
  X,
} from 'lucide-react';
import { desktop, reason } from '../bridge';
import type { Mapping } from './types';
import { NewTask, Welcome } from './NewTask';
import { Sources } from './Sources';
import { Progress } from './Progress';
import { Revision } from './Actions';
import { Activity, Overview, TaskDetail } from './Inspection';
import {
  dateOf,
  nameOf,
  running,
  states,
  type Action,
  type Context,
  type Controls,
  type Inventory,
  type Job,
  type Perform,
  type Request,
  type Summary,
  type Ticket,
} from './types';
import './materials.css';

type Props = {
  folder?: string;
  projectId?: string;
  initialRun?: string;
  useProject?: boolean;
  pick: () => Promise<void>;
  controls: Controls;
  close: () => void;
  toggleTheme: () => void;
  dark: boolean;
};
const tabs = [
  ['overview', '核对'],
  ['files', '资料'],
  ['events', '动态'],
];
function Recent({
  list,
  current,
  open,
  busy,
}: {
  list: Summary[];
  current?: Job;
  open: (id: string) => void;
  busy: boolean;
}) {
  return (
    <div className="mf-recent">
      <h4>这个目录下的任务</h4>
      {list.map((item) => {
        const value = current?.id === item.id ? current : item;
        return (
          <button
            key={item.id}
            className={current?.id === item.id ? 'mf-selected' : ''}
            onClick={() => open(item.id)}
            disabled={busy}
            title={item.request}
          >
            <b>{item.request}</b>
            <small>
              <span data-state={value.status}>{states[value.status]}</span>
              {dateOf(value.updated)}
            </small>
          </button>
        );
      })}
      {!list.length && <small>开始创作后，进度和成品会保存在这里。</small>}
    </div>
  );
}

export function Materials({ folder, projectId, initialRun, useProject, pick, controls, close, toggleTheme, dark }: Props) {
  const [scan, setScan] = useState<Inventory>();
  const [mappings, setMappings] = useState<Mapping[]>([]);
  const [job, setJob] = useState<Job>();
  const [list, setList] = useState<Summary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, notify] = useState('');
  const [right, show] = useState(true);
  const [tab, setTab] = useState('files');
  const [active, setActive] = useState('');
  const [fileId, select] = useState<string>();
  const [revision, revise] = useState<{ ticket?: Ticket }>();
  const [draft, changeDraft] = useState(0);
  const [template, setTemplate] = useState<Job>();
  const scroll = useRef<HTMLDivElement>(null);
  const side = useRef<HTMLDivElement>(null);
  const locked = useRef(false);
  const send: Request = useCallback(
    (verb, details = {}) => desktop('workspace', { ...details, folder, verb, projectId, useProject }),
    [folder, projectId, useProject],
  );
  const perform: Perform = useCallback((task) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    notify('');
    void task()
      .catch((e) => setError(reason(e)))
      .finally(() => {
        setBusy(false);
        locked.current = false;
      });
  }, []);
  const refreshList = useCallback(async () => {
    const items = await send<Summary[]>('list');
    setList(items);
    return items;
  }, [send]);
  const inspect = (id: string) => {
    setActive(id);
    setTab('overview');
    show(true);
  };
  const openFile = (id: string) => {
    const file = scan?.entries.find((e) => e.path === id || e.id === id);
    if (!file) {
      setError('资料清单中没有这个文件。');
      return;
    }
    select(file.id);
    setTab('files');
    show(true);
  };
  const load = useCallback(
    async (id?: string, reuse?: Job) => {
      const next = id ? await send<Job>('status', { runId: id }) : undefined;
      const input = await send<Inventory>(id ? 'sources' : 'scan', { runId: id });
      setJob(next);
      setScan(input);
      setTemplate(reuse);
      setMappings(next?.mappings ?? (reuse?.source === input.digest ? reuse.mappings : []));
      setTab(id ? 'overview' : 'files');
      select(undefined);
      setActive('');
      show(true);
      changeDraft((v) => v + 1);
    },
    [send],
  );
  useEffect(() => {
    if (!folder) return;
    perform(async () => {
      const items = await refreshList();
      await load(initialRun ?? items.find((s) => running(s.status))?.id ?? items[0]?.id);
    });
  }, [folder, initialRun, perform, load, refreshList]);
  useEffect(() => {
    if (!job || !running(job.status)) return;
    let disposed = false;
    const timer = window.setTimeout(() => {
      void send<Job>('status', { runId: job.id })
        .then((next) => {
          if (disposed) return;
          setJob((prev) => (prev?.id === next.id && prev.revision <= next.revision ? next : prev));
          if (!running(next.status)) void refreshList().catch((e) => setError(reason(e)));
        })
        .catch((e) => {
          if (!disposed) setError(reason(e));
        });
    }, 480);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [job, send, refreshList]);
  useEffect(() => {
    scroll.current?.scrollTo(0, 0);
  }, [job?.id, job?.status, draft]);
  useEffect(() => {
    side.current?.scrollTo(0, 0);
  }, [job?.id, tab, active, fileId]);
  const act: Action = (verb, details = {}) =>
    perform(async () => {
      const args = {
        runId: job?.id,
        revision: job?.revision,
        ...(verb === 'start' ? { mappings } : {}),
        ...details,
      };
      if (verb === 'preview') {
        await send('preview', args);
        return;
      }
      if (verb === 'export') {
        const result = await send<string | null>('export', args);
        if (result) notify('已导出并复核 · ' + result);
        return;
      }
      const next = await send<Job>(verb, args);
      setJob(next);
      setActive('');
      setTab('overview');
      show(true);
      await refreshList();
    });
  const ctx: Context | undefined = job ? { job, send, act, perform, busy } : undefined;
  const ticket = job?.tasks.find((t) => t.id === active);
  const canRetry =
    !!ticket?.attempt &&
    ticket.kind !== 'human' &&
    ticket.id !== 'scan' &&
    !(ticket.id === 'review' && ticket.recommended === 'editor') &&
    !running(job?.status) &&
    job?.status !== 'stopped';
  const reviseTicket = (ticket?: Ticket) => revise({ ticket });
  const choose = () => perform(pick);
  return (
    <div className="mf" aria-label="资料创作工作区">
      <header className="mf-bar drag">
        <button onClick={close}>
          <ArrowLeft />
          返回会话
        </button>
        <span />
        <LibraryBig />
        <b>资料创作</b>
        {folder && (
          <button title={folder} disabled={busy} onClick={choose}>
            <FolderOpen />
            <span>{nameOf(folder)}</span>
          </button>
        )}
        <div className="grow" />
        {folder && (
          <button title="切换核对面板" onClick={() => show(!right)}>
            <PanelRight />
          </button>
        )}
        <button title="切换主题" onClick={toggleTheme}>
          {dark ? <Sun /> : <Moon />}
        </button>
      </header>
      {(error || message) && (
        <div className={'mf-alert ' + (error ? 'mf-error' : '')} role={error ? 'alert' : 'status'}>
          {!error && <Check />}
          <span>{error || message}</span>
          <button
            aria-label="收起提示"
            onClick={() => {
              setError('');
              notify('');
            }}
          >
            <X />
          </button>
        </div>
      )}
      {!folder ? (
        <Welcome choose={choose} busy={busy} />
      ) : (
        <div className={'mf-body' + (!right ? ' mf-folded' : '')}>
          <div className="mf-rail">
            <button className="mf-create" onClick={() => perform(() => load())} disabled={busy}>
              <Plus />
              新建创作
            </button>
            <button title="选择其他资料目录" onClick={choose} disabled={busy}>
              <FolderOpen />
              更换资料夹
            </button>
            <Recent list={list} current={job} busy={busy} open={(id) => perform(() => load(id))} />
            <small>资料只读 · 进度保存在本机</small>
          </div>
          <div className="mf-core" ref={scroll}>
            {busy && (
              <div className="mf-working" role="status">
                <LoaderCircle className="spin" />
                正在处理…
              </div>
            )}
            {ctx ? (
              <Progress
                reconfigure={() => perform(() => load(undefined, ctx.job))}
                {...{ ctx, active: tab === 'overview' ? active : '', inspect, openFile, revise: reviseTicket }}
              />
            ) : scan ? (
              <NewTask
                key={draft}
                {...{ scan, controls, busy, act, perform, send, template, mapped: mappings.length }}
              />
            ) : (
              <div className="mf-wait">
                <ClipboardList />
                {busy ? '正在核对资料版本…' : '请重新扫描或更换资料夹'}
                {!busy && (
                  <button className="mf-secondary" onClick={() => perform(() => load())}>
                    <RefreshCw />
                    重新扫描
                  </button>
                )}
              </div>
            )}
          </div>
          {right && (
            <section className="mf-side">
              <div className="mf-tabs">
                {tabs
                  .filter(([id]) => job || id === 'files')
                  .map(([id, label]) => (
                    <button
                      key={id}
                      className={tab === id ? 'mf-current' : ''}
                      onClick={() => {
                        setTab(id);
                        setActive('');
                        select(undefined);
                      }}
                    >
                      {label}
                      {id === 'files' && scan ? ' ' + scan.entries.length : ''}
                    </button>
                  ))}
                <div className="grow" />
                <button
                  disabled={busy}
                  title={job ? '刷新任务' : '重新扫描资料'}
                  onClick={() =>
                    perform(async () => {
                      if (job) await load(job.id);
                      else {
                        const updated = await send<Inventory>('scan');
                        if (updated.digest !== scan?.digest) setMappings([]);
                        setScan(updated);
                        select(undefined);
                      }
                      await refreshList();
                    })
                  }
                >
                  <RefreshCw />
                </button>
              </div>
              <div className="mf-side-content" ref={side}>
                {tab === 'files' && scan && (
                  <Sources
                    {...{ scan, send, fileId, select, runId: job?.id }}
                    config={{ mappings, setMappings: job ? undefined : setMappings }}
                  />
                )}
                {tab === 'overview' &&
                  job &&
                  (ticket ? (
                    <TaskDetail
                      key={ticket.id}
                      {...{ job, ticket, send, inspect, openFile }}
                      retry={canRetry ? reviseTicket : undefined}
                    />
                  ) : (
                    <Overview {...{ job, openFile, inspect }} />
                  ))}
                {tab === 'events' && job && <Activity job={job} />}
              </div>
            </section>
          )}
        </div>
      )}
      {ctx && revision && <Revision ctx={ctx} ticket={revision.ticket} close={() => revise(undefined)} />}
    </div>
  );
}

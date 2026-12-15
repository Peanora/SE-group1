import { useEffect, useState, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronRight,
  FolderOpen,
  Play,
  RefreshCw,
  SlidersHorizontal,
  Square,
  TerminalSquare,
} from 'lucide-react';
import { desktop, reason, type CliSession } from './bridge';
import { useRunContext } from '../studio/RunContext';
import type { LocalCli } from '../settings/api';
import './cli.css';

type Overview = { agents: LocalCli[]; sessions: CliSession[] };
type ScreenProps = { projectId?: string; session: CliSession; fail: (text: string) => void };
const badges: Record<LocalCli['status'], string> = {
  ready: '已登录',
  login: '请检查登录',
  missing: '未检测到',
  terminal: '交互终端',
  unknown: '登录待核实',
};

function CliScreen({ projectId, session, fail }: ScreenProps) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!host.current) return;
    const id = session.id;
    const send = (op: string, params: Record<string, unknown> = {}) =>
      desktop('cli', { op, projectId, id, ...params }).catch((err) => fail(reason(err)));
    const term = new Terminal({
      cursorBlink: true,
      scrollback: 5000,
      fontSize: 14,
      fontFamily: 'Consolas, "Microsoft YaHei UI", monospace',
      lineHeight: 1.16,
      allowProposedApi: false,
      theme: { background: '#151923', foreground: '#e3e7ee', cursor: '#acc5ff', selectionBackground: '#465778' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    let live = true,
      seq = -1,
      done = false;
    const pending: { seq: number; chunk: string; code: number | null }[] = [];
    const append = (item: (typeof pending)[number]) => {
      if (item.seq <= seq) return;
      seq = item.seq;
      done = item.code !== null;
      if (item.chunk) term.write(item.chunk);
    };
    const off = window.taskflow.listen((event) => {
      const data = event.terminal;
      if (data?.id === id) {
        if (seq < 0) pending.push(data);
        else append(data);
      }
    });
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(host.current);
    term.onResize(({ cols, rows }) => {
      if (!done && seq >= 0) void send('resize', { cols, rows });
    });
    term.onData((text) => {
      if (done || seq < 0) return;
      for (let i = 0; i < text.length; i += 32768) void send('input', { text: text.slice(i, i + 32768) });
    });
    term.attachCustomKeyEventHandler((e) => {
      if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && e.code === 'KeyC' && term.hasSelection()) {
        void navigator.clipboard.writeText(term.getSelection()).catch(() => fail('复制失败，请重试。'));
        return false;
      }
      return true;
    });
    void desktop<CliSession & { output: string }>('cli', { op: 'snapshot', projectId, id }).then(
      (data) => {
        if (!live) return;
        fit.fit();
        append({ ...data, chunk: data.output });
        pending.forEach(append);
        pending.length = 0;
        if (!done) void send('resize', { cols: term.cols, rows: term.rows });
        term.focus();
      },
      (e) => {
        if (live) fail(reason(e));
      },
    );
    return () => {
      live = false;
      off();
      observer.disconnect();
      term.dispose();
    };
  }, [projectId, session.id, fail]);
  return <div className="cliScreen" ref={host} aria-label="原生 CLI 终端" />;
}

function Row({ agent, open, busy }: { agent: LocalCli; open: () => void; busy: boolean }) {
  return (
    <div className="cliAgent">
      <div className={'cliMark cli-' + agent.key}>
        <TerminalSquare size={18} />
      </div>
      <div className="cliName">
        <strong>{agent.name}</strong>
        <small>
          {agent.command}
          {agent.configured ? ' · 可分配角色' : ''}
        </small>
      </div>
      <span className={'cliStatus ' + agent.status}>{badges[agent.status]}</span>
      {agent.installed && (
        <button className="minor" disabled={busy} aria-label={'启动 ' + agent.name} onClick={open}>
          <Play />
          启动
        </button>
      )}
    </div>
  );
}
export function CliPanel({ dir, pick }: { dir?: string; pick: () => void }) {
  const { project } = useRunContext();
  const projectId = project?.id;
  const [data, setData] = useState<Overview>({ agents: [], sessions: [] });
  const [active, setActive] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const [ending, end] = useState(false);
  const call = <T,>(op: string, params: Record<string, unknown> = {}) =>
    desktop<T>('cli', { projectId, op, ...params });
  const selected = data.sessions.find((item) => item.id === active);
  const installed = data.agents.filter((a) => a.installed);
  const missing = data.agents.filter((a) => !a.installed);
  const label = (key: string) => data.agents.find((a) => a.key === key)?.name ?? key;
  const reload = async () => setData(await call<Overview>('list'));
  async function execute(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    fail('');
    try {
      await fn();
      await reload();
    } catch (e) {
      fail(reason(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void reload().catch((e) => fail(reason(e)));
    return window.taskflow.listen(({ terminal }) => {
      if (terminal && terminal.code !== null && terminal.owner === (projectId || '_new'))
        void reload().catch((e) => fail(reason(e)));
    });
  }, [projectId]);
  function open(agent: LocalCli) {
    if (!dir) {
      pick();
      return;
    }
    void execute(async () => {
      const opened = await call<CliSession | null>('open', { key: agent.key });
      if (opened) setActive(opened.id);
    });
  }
  const stop = () =>
    void execute(async () => {
      await call('close', { id: active });
      setActive('');
      end(false);
    });
  const errorLine = error && (
    <p className="alert cliError" role="alert">
      {error}
    </p>
  );
  if (selected)
    return (
      <div className="cliConsole">
        <div className="cliToolbar">
          <button
            aria-label="返回 CLI 列表"
            onClick={() => {
              setActive('');
              end(false);
              fail('');
            }}
          >
            <ArrowLeft />
          </button>
          <strong>{label(selected.key)}</strong>
          <small title={selected.dir}>{selected.dir}</small>
          <button className="minor" onClick={() => (selected.code === null ? end(true) : stop())}>
            <Square />
            {selected.code === null ? '结束' : '移除'}
          </button>
        </div>
        {ending && (
          <div className="cliToolbar">
            <span>结束这个 CLI 进程？</span>
            <button onClick={() => end(false)}>取消</button>
            <button className="primary" onClick={stop}>
              确认结束
            </button>
          </div>
        )}
        {errorLine}
        <CliScreen session={selected} projectId={projectId} fail={fail} />
        <div className="cliFooter">
          {selected.code === null
            ? '正在运行 · 返回列表后会话仍在运行 · Ctrl+Shift+C 复制选区'
            : '进程已退出 · 退出码 ' + selected.code}
        </div>
      </div>
    );
  return (
    <div className="scroll cliCatalog">
      <div className="cliHeading">
        <div>
          <h2>本机 CLI</h2>
          <p>
            {installed.length} 个已发现 · {installed.filter((a) => a.configured).length} 个可分配角色
          </p>
        </div>
        <button
          className="minor"
          title="重新检测"
          disabled={busy}
          onClick={() =>
            void execute(async () => {
              await call('refresh');
            })
          }
        >
          <RefreshCw className={busy ? 'spin' : ''} />
          重新检测
        </button>
      </div>
      <div className="cliLocation">
        <button title={dir} onClick={pick}>
          <FolderOpen />
          <span>{dir || '选择启动目录'}</span>
        </button>
        <button className="minor" onClick={() => void desktop('roles').catch((e) => fail(reason(e)))}>
          <SlidersHorizontal />
          分配角色
          <ArrowUpRight />
        </button>
      </div>
      {errorLine}
      {data.sessions.length > 0 && (
        <>
          <h4>会话</h4>
          {data.sessions.map((s) => (
            <button
              className="cliSession"
              key={s.id}
              onClick={() => {
                fail('');
                setActive(s.id);
              }}
            >
              <i className={'point ' + (s.code === null ? 'running' : '')} />
              <b>{label(s.key)}</b>
              <small>{s.dir}</small>
              <span>{s.code === null ? '运行中' : '已退出'}</span>
              <ChevronRight />
            </button>
          ))}
        </>
      )}
      <h4>可启动</h4>
      {installed.map((a) => (
        <Row key={a.key} agent={a} busy={busy} open={() => open(a)} />
      ))}
      {!installed.length && <p>安装 CLI 后点击「重新检测」。也可在启动 Taskflow 前指定工具的绝对路径。</p>}
      <p className="cliHint">
        启动后直接与 CLI 交互，沿用该工具的账户和权限。只有分配给研发角色的 CLI 才会参与自动流程。
      </p>
      <details className="cliMore">
        <summary>未检测到的工具 · {missing.length}</summary>
        <p>
          在系统 PATH 中安装对应程序，或设置环境变量指向程序的绝对路径。例如 TASKFLOW_GEMINI_EXE 可指向 gemini 的
          JS 入口。更改环境变量后请重启。
        </p>
        {missing.map((a) => (
          <div className="cliMissing" key={a.key}>
            <span>{a.name}</span>
            <code>TASKFLOW_{a.key.toUpperCase()}_EXE</code>
          </div>
        ))}
      </details>
    </div>
  );
}

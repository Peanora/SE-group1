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
  Sparkles,
  Square,
  TerminalSquare,
} from 'lucide-react';
import { desktop, formatWindowK, reason, shortModelName, type CliSession, type ModelSelection } from './bridge';
import { useRunContext } from '../studio/RunContext';
import type { LocalCli } from '../settings/api';
import './cli.css';

type Overview = { agents: LocalCli[]; sessions: CliSession[] };
type ScreenProps = { projectId?: string; session: CliSession; fail: (text: string) => void };
const badges: Record<LocalCli['status'], string> = {
  ready: '已就绪',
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
      fontSize: 13.5,
      fontFamily: '"Cascadia Code", Consolas, "Microsoft YaHei UI", monospace',
      lineHeight: 1.24,
      allowProposedApi: false,
      theme: { background: '#111621', foreground: '#e5ebf5', cursor: '#7aa2ff', selectionBackground: '#384b6e' },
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

function Row({
  agent,
  chosenModel,
  onChooseModel,
  open,
  onUseForChat,
  busy,
}: {
  agent: LocalCli;
  chosenModel: string;
  onChooseModel: (model: string) => void;
  open: () => void;
  onUseForChat?: (selection: ModelSelection) => void;
  busy: boolean;
}) {
  const models = agent.models ?? [];
  const defaultM = agent.defaultModel || agent.model;
  const effectiveModel = chosenModel || models.find(m => m.id === defaultM)?.id || models[0]?.id || '';
  const useNative = agent.id === 'codex-local' || agent.id === 'cli-agy' || agent.id === 'cli-opencode';
  return (
    <div className="cliAgentCard">
      <div className="cliAgentTop">
        <div className={'cliMark cli-' + agent.key}>
          <TerminalSquare size={17} />
        </div>
        <div className="cliName">
          <div className="cliTitleLine">
            <strong>{agent.name}</strong>
            {agent.version && <span className="cliVersionTag">{agent.version}</span>}
            <span className={'cliStatusBadge st-' + agent.status}>{badges[agent.status]}</span>
          </div>
          <small>
            {agent.command}
            {agent.configured && agent.role ? ' · 可分配研发角色' : ''}
            {models.length > 0 ? ` · 已发现 ${models.length} 个模型` : ''}
          </small>
        </div>
        <div className="cliRowActions">
          {agent.installed && agent.role && agent.configured && onUseForChat && (
            <button
              type="button"
              className="minor cliUseBtn"
              disabled={busy}
              title={useNative ? '选用本机 ' + agent.name + ' 进行对话和原生编码' : '在对话与工作流中使用 ' + agent.name}
              onClick={() =>
                onUseForChat({
                  targetId: agent.id,
                  ...(useNative ? { executor: 'native' as const } : {}),
                  ...(effectiveModel ? { model: effectiveModel } : {}),
                })
              }
            >
              <Sparkles />
              <span>{useNative ? '原生 Agent' : '选用'}</span>
            </button>
          )}
          {agent.installed && (
            <button className="minor cliLaunchBtn" disabled={busy} aria-label={'启动 ' + agent.name} onClick={open}>
              <Play />
              启动
            </button>
          )}
        </div>
      </div>
      {(models.length > 0 || agent.authNote) && (
        <div className="cliAgentMeta">
          {models.length > 0 && (
            <label className="cliModelSelectWrap">
              <span>模型</span>
              <select
                aria-label={agent.name + ' 模型'}
                value={effectiveModel}
                onChange={(e) => onChooseModel(e.target.value)}
              >
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {shortModelName(m.label || m.id)}
                    {m.contextK ? ` · ${formatWindowK(m.contextK * 1000)}` : ''}
                    {m.isUserDefault ? ' (默认)' : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
          {agent.authNote && <span className="cliAuthNote">{agent.authNote}</span>}
          {!models.length && defaultM && defaultM !== agent.key + '-default' && (
            <span className="cliAuthNote">默认模型：{defaultM}</span>
          )}
        </div>
      )}
    </div>
  );
}

export function CliPanel({
  dir,
  pick,
  onUseForChat,
  onCatalogRefresh,
}: {
  dir?: string;
  pick: () => void;
  onUseForChat?: (selection: ModelSelection) => void;
  onCatalogRefresh?: () => void;
}) {
  const { project } = useRunContext();
  const projectId = project?.id;
  const [data, setData] = useState<Overview>({ agents: [], sessions: [] });
  const [pickedModels, setPickedModels] = useState<Record<string, string>>({});
  const [active, setActive] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const [ending, end] = useState(false);
  const call = <T,>(op: string, params: Record<string, unknown> = {}) =>
    desktop<T>('cli', { projectId, op, ...params });
  const selected = data.sessions.find((item) => item.id === active);
  const installed = data.agents.filter((a) => a.installed);
  const missing = data.agents.filter((a) => !a.installed);
  const discoveredModelTotal = installed.reduce((sum, a) => sum + (a.models?.length ?? 0), 0);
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
    const chosenModel = pickedModels[agent.key] || agent.models?.[0]?.id || '';
    void execute(async () => {
      const opened = await call<CliSession | null>('open', {
        key: agent.key,
        ...(chosenModel ? { model: chosenModel } : {}),
      });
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
          {selected.model && <span className="cliVersionTag">{shortModelName(selected.model)}</span>}
          <small title={selected.dir}>{selected.dir}</small>
          <button className="minor" onClick={() => (selected.code === null ? end(true) : stop())}>
            <Square />
            {selected.code === null ? '结束' : '移除'}
          </button>
        </div>
        {ending && (
          <div className="cliToolbar cliConfirmBar">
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
            {discoveredModelTotal > 0 ? ` · ${discoveredModelTotal} 个本地模型` : ''}
          </p>
        </div>
        <button
          className="minor"
          title="重新检测"
          disabled={busy}
          onClick={() =>
            void execute(async () => {
              await call('refresh');
              onCatalogRefresh?.();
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
          <h4>活动会话</h4>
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
              {s.model && <span className="cliVersionTag">{shortModelName(s.model)}</span>}
              <small>{s.dir}</small>
              <span>{s.code === null ? '运行中' : '已退出'}</span>
              <ChevronRight />
            </button>
          ))}
        </>
      )}
      <h4>已安装工具</h4>
      <div className="cliList">
        {installed.map((a) => (
          <Row
            key={a.key}
            agent={a}
            chosenModel={pickedModels[a.key] ?? ''}
            onChooseModel={(m) => setPickedModels((prev) => ({ ...prev, [a.key]: m }))}
            busy={busy}
            open={() => open(a)}
            onUseForChat={onUseForChat}
          />
        ))}
      </div>
      {!installed.length && <p className="cliHint">安装 CLI 后点击「重新检测」。也可在启动 Taskflow 前指定工具的绝对路径。</p>}
      <p className="cliHint">
        选用本机模型后，主管对话和新工作流会使用所选模型。Codex、Antigravity 和 OpenCode 支持原生编码，可在输入框切换到 Taskflow 托管。「启动」会在选定目录打开交互终端。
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

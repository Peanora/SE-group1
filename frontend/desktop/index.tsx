import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  FileText,
  Files,
  FolderOpen,
  GitCompare,
  GitFork,
  MessageSquare,
  MonitorPlay,
  PanelLeft,
  PanelRight,
  Paperclip,
  Plus,
  Search,
  Settings2,
  Square,
  SquarePen,
  TerminalSquare,
  SquareDashedBottomCode,
  Workflow,
  X,
  Maximize2,
  Minimize2,
  CircleAlert,
  RefreshCw,
} from 'lucide-react';
import { RunProvider, useRunContext } from '../studio/RunContext';
import { studioApi, formatTime } from '../studio/api';
import { BrandMark, runStatusText } from '../studio/Sidebar';
import { desktop, reason, labels, stageLabel, type Preferences, type Message } from './bridge';
import { Control, RunTools, type Intent, type Request } from './Actions';
import { Engineer, type Pane } from './Engineer';
import './styles.css';

const tabs = [
  ['flow', '流程', Workflow],
  ['files', '文件', Files],
  ['diff', '差异', GitCompare],
  ['terminal', '终端', TerminalSquare],
  ['cli', 'CLI', SquareDashedBottomCode],
  ['preview', '预览', MonitorPlay],
] as const;
const intentText: Record<Intent, string> = {
  start: '需求已记入项目。确认后开始开发。',
  pause: '当前正在执行。可先在检查点暂停，再提交补充要求。',
  revise: '需求正在等待确认。可以把这条意见交回需求会议。',
  decision: '当前步骤正在等你审批。可以带着这条意见退回修订。',
  retry: '可带着这条意见重新执行一个步骤，保留历史记录。',
  iterate: '可基于已交付版本发起迭代，原版本会保留。',
  inspect: '当前状态暂不支持直接修改，请先检查工作台。',
  approve: '',
  resume: '',
  stop: '',
  ask: '',
};
function App({
  prefs: initial,
  error,
  setError,
}: {
  prefs: Preferences;
  error: string;
  setError: (e: string) => void;
}) {
  const ctx = useRunContext();
  const { project, projects, currentRun: run, automatic: ad, activeRunStatus: status } = ctx;
  const pid = project?.id;
  const [prefs, save] = useState(initial);
  const [draft, setDraft] = useState('');
  const [mode, setMode] = useState<'auto' | 'work' | 'ask'>('auto');
  const [template, setTemplate] = useState<'standard' | 'fast'>('standard');
  const [left, setLeft] = useState(true);
  const [right, setRight] = useState(false);
  const [wide, setWide] = useState(false);
  const [pane, setPane] = useState<Pane>('flow');
  const [focus, setFocus] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState(false);
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [stream, setStream] = useState('');
  const [asking, setAsking] = useState(false);
  const [request, setRequest] = useState<Request>();
  const [exit, setExit] = useState(false);
  const [sourceName, setSourceName] = useState('');
  const [pending, setPending] = useState('');
  const [role, setRole] = useState('');
  const [loading, setLoading] = useState(true);
  const dir = prefs.folders[pid || '_new'];
  const attached = useRef<HTMLInputElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const following = useRef(true);
  const prev = useRef({ id: run?.id, status });
  const thread = { projectId: pid, runId: run?.id };
  const showPane = (p: Pane, stage = '') => {
    setPane(p);
    setRight(true);
    setFocus(stage);
  };
  const closePane = () => {
    setWide(false);
    setRight(false);
  };
  function sidebar(searchMode = false) {
    const hiddenByPanel = right && window.matchMedia('(max-width: 980px)').matches;
    if (hiddenByPanel) closePane();
    setLeft(hiddenByPanel || searchMode || !left);
    if (searchMode) setFilter(true);
  }
  async function perform(task: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await task();
    } catch (e) {
      setError(reason(e));
    } finally {
      setBusy(false);
    }
  }
  const studio = () => void desktop('studio', thread).catch((e) => setError(reason(e)));
  const pick = () =>
    void perform(async () => {
      save(await desktop<Preferences>('pick', thread));
      showPane(pane === 'cli' && right ? 'cli' : 'files');
    });
  const refresh = async () => {
    const { projects: list } = await studioApi.listProjects();
    ctx.setProjects(list);
    if (pid && list.some((p) => p.id === pid)) await ctx.loadProject(pid, run?.id);
    else if (pid) {
      ctx.setProject(null);
      ctx.setAutomatic(null);
    }
  };
  useEffect(() => {
    if (ctx.health || error) setLoading(false);
  }, [ctx.health, error]);
  useEffect(() =>
    window.taskflow.listen((ev) => {
      if (ev.delta && ev.projectId === pid) setStream((s) => s + ev.delta);
      if (ev.refresh) void refresh().catch((e) => setError(reason(e)));
      if (ev.closing) {
        if (
          ev.cliActive ||
          ctx.isRunActive ||
          asking ||
          busy ||
          draft.trim() ||
          projects.some((p) => p.id !== pid && p.latestRunStatus === 'running')
        )
          setExit(true);
        else void window.taskflow.close();
      }
    }),
  );
  useEffect(() => {
    const last = prev.current;
    if (
      run &&
      last.id === run.id &&
      last.status !== status &&
      ['completed', 'failed', 'paused', 'awaiting_human', 'awaiting_prd_approval'].includes(status)
    ) {
      void desktop('notify', { text: project?.name + ' · ' + (labels[status] || status) });
    }
    prev.current = { id: run?.id, status };
  }, [run?.id, status, project?.name]);
  useEffect(() => {
    let active = true;
    setMessages([]);
    setPending('');
    setStream('');
    setFocus('');
    setRole('');
    setRequest(undefined);
    if (pid) {
      void desktop<Message[]>('history', { projectId: pid })
        .then((rows) => {
          if (!active) return;
          setMessages(rows);
          const last = rows.filter((m) => m.role === 'user').at(-1);
          if (last?.runId === run?.id && last?.text && rows.at(-1)?.text.startsWith('已提交暂停并保留意见'))
            setPending(last.text);
        })
        .catch((e) => setError(reason(e)));
    }
    return () => {
      active = false;
    };
  }, [pid]);
  useEffect(() => {
    if (following.current) bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages, stream, asking, status, run?.id, ctx.sseEvents, role, ad?.prdApproval?.challengeId]);
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (request || exit || busy || (e.target instanceof Element && e.target.closest('.xterm'))) return;
      if (e.ctrlKey && e.key === 'b') {
        e.preventDefault();
        sidebar();
      }
      if (e.ctrlKey && e.key === 'k') {
        e.preventDefault();
        sidebar(true);
      }
      if (e.ctrlKey && e.key === 'n') {
        e.preventDefault();
        newSession();
      }
      if (e.key === 'Escape') closePane();
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  });
  async function switchProject(id: string, inherit = false) {
    const current = await ctx.loadProject(id);
    setDraft('');
    setSourceName('');
    following.current = true;
    setTemplate(current?.workflowTemplate ?? 'standard');
    save(await desktop<Preferences>('select', { projectId: id, inherit }));
    showPane('flow');
    setWide(false);
  }
  function newSession() {
    if (busy) return;
    ctx.setProject(null);
    ctx.setAutomatic(null);
    setDraft('');
    setMode('auto');
    setSourceName('');
    setPending('');
    setRequest(undefined);
    setError('');
    setTemplate('standard');
    closePane();
    history.replaceState(null, '', location.pathname);
    input.current?.focus();
  }
  async function note(text: string, system = false, runId = run?.id) {
    const row = await desktop<Message>('note', { projectId: pid, runId, text, system });
    setMessages((prev) => [...prev, row]);
  }
  function open(action: Intent, text = '') {
    if (!pid) return;
    setError('');
    following.current = true;
    setRequest({
      action,
      projectId: pid,
      runId: run?.id,
      status,
      text,
      challenge:
        status === 'awaiting_prd_approval'
          ? ((ad?.prdApproval ?? run?.prdApproval)?.challengeId ?? undefined)
          : run?.pendingGateChallenge?.challengeId,
      revision: project?.sourceVersion?.revision ?? project?.currentSourceRevision,
    });
  }
  async function create(text: string, docx?: string, filename?: string) {
    const title =
      (filename ?? sourceName).replace(/\.(md|txt|docx)$/i, '') ||
      text.split(/[\n。！？]/)[0].slice(0, 32) ||
      '新项目';
    const { project: p } = await studioApi.createProject({
      filename: filename || sourceName || '需求.md',
      name: title,
      ...(docx ? { fileBase64: docx } : { content: text }),
    });
    const { projects: list } = await studioApi.listProjects();
    ctx.setProjects(list);
    await switchProject(p.id, true);
  }
  async function importFile(file: File) {
    if (file.size > 4 * 1024 * 1024) throw Error('文档大小超过 4 MB');
    if (file.name.toLowerCase().endsWith('.docx')) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let raw = '';
      for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
      await create('', btoa(raw), file.name);
    } else {
      const text = await file.text();
      if (text.length > 100000) throw Error('正文超过 100000 字');
      setDraft(text);
      setSourceName(file.name);
      input.current?.focus();
    }
  }
  async function send() {
    const text = draft.trim();
    if (!text || busy) return;
    following.current = true;
    setRole('');
    if (!pid) {
      await create(text);
      return;
    }
    if (
      mode === 'ask' ||
      (mode === 'auto' &&
        /(?:[?？]$|^(?:为什么|请问|能否|怎么|如何|分析|帮我分析|检查一下|现在进度|还有哪些))/.test(text))
    ) {
      open('ask', text);
      return;
    }
    if (text.length > 4000) throw Error('单次补充最多 4000 字');
    if (!run && project) {
      const version = project.sourceVersion;
      const revision = version?.revision ?? project.currentSourceRevision;
      const generation = version?.generation ?? project.sourceGeneration;
      if (!revision || generation == null) throw Error('缺少需求版本，请刷新');
      const content = (project.source?.content ?? project.source?.text ?? '') + '\n\n补充要求\n' + text;
      await studioApi.updateSource(pid, revision, generation, '需求.md', content);
      await ctx.loadProject(pid);
      await note('需求已更新，启动前可在文件面板核对原文。', true);
      setDraft('');
      showPane('files');
      return;
    }
    const action = await desktop<Intent>('route', thread);
    await note(text);
    setDraft('');
    setPending(text);
    await note(intentText[action] || '请核对当前状态。', true);
    if (action !== 'inspect') open(action, text);
  }
  async function ask(text: string) {
    setRequest(undefined);
    setAsking(true);
    setStream('');
    setDraft('');
    setMessages((prev) => [
      ...prev,
      { text, id: 'pending', role: 'user', time: new Date().toISOString(), runId: run?.id },
    ]);
    try {
      await desktop('ask', { ...thread, text, confirmed: true });
    } catch (e) {
      setDraft(text);
      throw e;
    } finally {
      setAsking(false);
      setStream('');
      setMessages(await desktop<Message[]>('history', thread));
    }
  }
  async function done(text: string, id?: string) {
    if (!pid) return;
    if (request?.action !== 'pause') setPending('');
    await note(text, true, id);
    await ctx.loadProject(pid, id);
    ctx.setProjects((await studioApi.listProjects()).projects);
    showPane('flow');
  }
  const historyItems = projects.filter((p) => p.name.toLowerCase().includes(search.toLowerCase()));
  const source = project?.source?.content ?? project?.source?.text ?? '';
  const active = ad?.phase ?? run?.currentNodeId ?? '';
  const traces = run?.nodeTraces ?? ad?.nodeTraces ?? {};
  const relevant = (message?: string) =>
    !ctx.awaiting &&
    message &&
    message !== '节点白盒轨迹已更新' &&
    message !== ad?.progress?.message &&
    message !== ad?.error;
  const latest = ctx.sseEvents
    .filter((e) => e.runId === run?.id && relevant(e.message))
    .filter((e, i, rows) => rows[i - 1]?.message !== e.message)
    .slice(-3);
  const agents = Object.values(traces).filter((t) => t.status !== 'pending' && t.status !== 'skipped');
  const currentAgent = agents.find((t) => t.nodeId === role);
  const log =
    run?.events
      ?.filter((e) => relevant(e.message))
      .filter((e, i, rows) => rows[i - 1]?.message !== e.message)
      .slice(-3) ?? [];
  return (
    <div className={'desk' + (wide && right ? ' expanded' : '')}>
      {left && (
        <aside>
          <div className="brand drag">
            <BrandMark />
            Taskflow
          </div>
          <button className="new" onClick={newSession} disabled={busy}>
            <SquarePen />
            新建会话<kbd>Ctrl N</kbd>
          </button>
          <button
            className="sideAction"
            onClick={() => {
              setFilter(!filter);
              setSearch('');
            }}
          >
            <Search />
            搜索项目<kbd>Ctrl K</kbd>
          </button>
          {filter && (
            <input
              autoFocus
              className="search"
              placeholder="项目名称"
              aria-label="筛选项目"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          )}
          <div className="sideHeading">
            项目会话 <span>{projects.length}</span>
          </div>
          <div className="scroll sessions">
            {historyItems.map((p) => (
              <div key={p.id}>
                <button
                  title={p.name}
                  className={'row session ' + (pid === p.id && !role ? 'chosen' : '')}
                  disabled={busy}
                  onClick={() => {
                    setRole('');
                    void perform(() => switchProject(p.id));
                  }}
                >
                  <MessageSquare />
                  <span>{p.name}</span>
                  {(pid === p.id ? ctx.isRunActive : p.latestRunStatus === 'running') && <i className="dot" />}
                </button>
                {pid === p.id && agents.length > 0 && (
                  <div className="threads">
                    {agents.map((t) => (
                      <button
                        key={t.nodeId}
                        disabled={busy}
                        className={'row ' + (role === t.nodeId ? 'chosen' : '')}
                        onClick={() => {
                          setRole(t.nodeId);
                          showPane('flow', t.nodeId);
                          setWide(false);
                        }}
                      >
                        <i className={'point ' + t.status} />
                        <span>{t.title || stageLabel(t.nodeId)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
            {!historyItems.length && (
              <p>{projects.length ? '没有匹配的项目' : '发送第一条需求后，会话会保存在这里。'}</p>
            )}
          </div>
          <div className="foot">
            <button
              className="sideAction"
              onClick={() => {
                showPane('cli');
                setWide(true);
              }}
            >
              <TerminalSquare />
              本机 CLI
            </button>
            <button className="sideAction" onClick={studio}>
              <Workflow />
              完整工作台
              <ArrowUpRight />
            </button>
            <button
              className="sideAction"
              onClick={() => void desktop('settings').catch((e) => setError(reason(e)))}
            >
              <Settings2 />
              模型设置
            </button>
          </div>
        </aside>
      )}
      <div className="main">
        <header className="bar drag">
          <button title="切换侧栏 (Ctrl+B)" onClick={() => sidebar()}>
            <PanelLeft />
          </button>
          <b>{project?.name ?? '新建会话'}</b>
          {run && (
            <select
              aria-label="选择运行"
              disabled={busy}
              value={run.id}
              onChange={(e) => {
                const id = e.target.value;
                void perform(async () => {
                  await ctx.selectRun(id);
                  setFocus('');
                  setRole('');
                  setPending('');
                });
              }}
            >
              {ctx.sortedRuns.map((r, i) => (
                <option key={r.id} value={r.id}>
                  第 {ctx.sortedRuns.length - i} 轮 · {formatTime(r.createdAt, true)}
                </option>
              ))}
            </select>
          )}
          <div className="grow" />
          <button title="刷新项目" onClick={() => void perform(refresh)}>
            <RefreshCw />
          </button>
          <button title="打开完整工作台" onClick={studio}>
            <Workflow />
          </button>
          <button
            className={right ? 'active' : ''}
            title="切换工程面板"
            onClick={() => (right ? closePane() : showPane(pane))}
          >
            <PanelRight />
          </button>
        </header>
        <div className="split">
          <main>
            {!project ? (
              <div className="welcome">
                <div className="mark">
                  <BrandMark />
                </div>
                <h1>{loading ? '正在连接本机工作台…' : '想做个什么项目？'}</h1>
                <p>从一句需求开始，或打开已有的 Git 项目。</p>
              </div>
            ) : (
              <div
                className="scroll transcript"
                onScroll={(e) => {
                  const el = e.currentTarget;
                  following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
                }}
              >
                <div className="column">
                  {currentAgent ? (
                    <>
                      <button className="minor" onClick={() => setRole('')}>
                        返回主会话
                      </button>
                      <h3>{currentAgent.title}</h3>
                      <p>
                        {currentAgent.agentRole} · {labels[currentAgent.status] ?? currentAgent.status}
                      </p>
                      <p>{currentAgent.summary}</p>
                      {currentAgent.logs?.map((m, i) => (
                        <p key={i} className="log">
                          {m.message}
                        </p>
                      ))}
                      <p>节点记录可在右侧展开。下方输入仍发送给项目主管。</p>
                    </>
                  ) : (
                    <>
                      <div className="user sourceText">
                        {source.length > 1800 ? (
                          <details>
                            <summary>{source.slice(0, 125)}…</summary>
                            {source}
                          </details>
                        ) : (
                          source
                        )}
                      </div>
                      <div className="speaker">
                        <BrandMark />
                        Taskflow
                      </div>
                      {!run && (
                        <div className="reply">需求已经保存。你可以继续补充，也可以确认流程后开始开发。</div>
                      )}
                      {messages
                        .filter((m) => !m.runId || m.runId === run?.id)
                        .map((m) => (
                          <div key={m.id} className={'message ' + m.role}>
                            {m.role === 'assistant' && (
                              <div className="speaker">
                                <BrandMark />
                                项目主管 <small>{m.model}</small>
                              </div>
                            )}
                            {m.text}
                            {m.role === 'assistant' && (
                              <button
                                className="suggest"
                                disabled={busy}
                                onClick={() => {
                                  setMode('work');
                                  setDraft(m.text);
                                  input.current?.focus();
                                }}
                              >
                                用作修改草稿 <ArrowUpRight />
                              </button>
                            )}
                            {m.usage && (
                              <small className="usage">
                                输入 {m.usage.inputTokens ?? '未知'} · 输出 {m.usage.outputTokens ?? '未知'} tokens
                              </small>
                            )}
                          </div>
                        ))}
                      {asking && (
                        <div className="message assistant">
                          <div className="speaker">
                            <BrandMark />
                            项目主管
                          </div>
                          {stream || '正在分析项目…'}
                        </div>
                      )}
                    </>
                  )}
                  {run && (
                    <div className="activity">
                      <strong>
                        <i className={'point ' + status} />
                        {labels[status] ?? runStatusText(run, ad)}
                        {active && active !== status ? ' · ' + stageLabel(active) : ''}
                      </strong>
                      {ctx.isRunActive && <small>{ctx.sseConnected ? '实时同步' : '定期同步'}</small>}
                      {ad?.progress?.message && <p>{ad.progress.message}</p>}
                      {ad?.error && <p className="alert">{ad.error}</p>}
                      {latest.length > 0
                        ? latest.map((e) => (
                            <button key={e.seq} onClick={() => showPane('flow', e.nodeId ?? '')}>
                              {e.message}
                            </button>
                          ))
                        : log.map((e, i) => (
                            <button key={i} onClick={() => showPane('flow', e.stageId ?? '')}>
                              {e.message}
                            </button>
                          ))}
                      {status === 'awaiting_prd_approval' && (ad?.prdApproval ?? run.prdApproval)?.challengeId && (
                        <div className="decision">
                          <strong>待确认第 {(ad?.prdApproval ?? run.prdApproval)?.round} 轮需求</strong>
                          {ad?.meeting?.prd?.executiveSummary && <p>{ad.meeting.prd.executiveSummary}</p>}
                          {ad?.meeting?.prd?.inScope?.map((item) => (
                            <details key={item.id}>
                              <summary>
                                {item.id} · {item.title}
                              </summary>
                              <p>{item.requirement}</p>
                            </details>
                          ))}
                          {ad?.meeting?.prd?.openIssues?.map((item) => (
                            <p className="alert" key={item.id}>
                              {item.title} · {item.detail}
                            </p>
                          ))}
                        </div>
                      )}
                      {ctx.awaiting && <p>点击「查看详情」核对完整内容。可直接输入修订要求，或批准继续。</p>}
                    </div>
                  )}
                  <div className="controls">
                    <RunTools open={(a) => open(a, a === 'retry' ? pending : '')} studio={studio} />
                  </div>
                  {pending && status === 'paused' && <p>补充要求已保留。选择「返工」可带入本次意见。</p>}
                  <div ref={bottom} />
                </div>
              </div>
            )}
            <div className="composerArea">
              {error && !request && (
                <div className="problem">
                  <CircleAlert />
                  <span>{error}</span>
                  <button aria-label="关闭提示" onClick={() => setError('')}>
                    <X />
                  </button>
                </div>
              )}
              <div className="composer">
                {sourceName && (
                  <div className="attachment">
                    <FileText />
                    {sourceName}
                    <button
                      title="移除文档"
                      onClick={() => {
                        setSourceName('');
                        setDraft('');
                      }}
                    >
                      <X />
                    </button>
                  </div>
                )}
                <textarea
                  ref={input}
                  autoFocus
                  aria-label="输入需求或指令"
                  rows={3}
                  value={draft}
                  disabled={busy}
                  maxLength={pid ? 16000 : 100000}
                  placeholder={
                    !pid
                      ? '描述你想开发的软件…'
                      : mode === 'ask'
                        ? '询问项目进度、问题原因或变更影响…'
                        : !run
                          ? '继续补充需求…'
                          : '提出修改，或向主管提问…'
                  }
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void perform(send);
                    }
                  }}
                />
                <div className="tools">
                  {!pid && (
                    <>
                      <input
                        hidden
                        type="file"
                        ref={attached}
                        accept=".md,.txt,.docx"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.target.value = '';
                          if (file) void perform(() => importFile(file));
                        }}
                      />
                      <button title="导入需求文档" onClick={() => attached.current?.click()}>
                        <Plus />
                      </button>
                    </>
                  )}
                  {pid && (
                    <select
                      aria-label="对话模式"
                      value={mode}
                      onChange={(e) => setMode(e.target.value as 'auto' | 'work' | 'ask')}
                    >
                      <option value="auto">项目主管</option>
                      <option value="work">{run ? '调整开发' : '补充需求'}</option>
                      <option value="ask">咨询主管</option>
                    </select>
                  )}
                  <div className="grow" />
                  {(!run || ad?.canIterate) && (
                    <select
                      aria-label="工作流"
                      value={template}
                      onChange={(e) => setTemplate(e.target.value as 'standard' | 'fast')}
                    >
                      <option value="standard">标准流程</option>
                      <option value="fast">快速流程</option>
                    </select>
                  )}
                  {asking ? (
                    <button className="send" title="停止回复" onClick={() => void desktop('cancel', thread)}>
                      <Square />
                    </button>
                  ) : (
                    <button
                      className="send"
                      title="发送 (Enter)"
                      aria-label="发送"
                      disabled={!draft.trim() || busy || loading}
                      onClick={() => void perform(send)}
                    >
                      <ArrowUp />
                    </button>
                  )}
                </div>
              </div>
              <div className="under">
                <button title={dir || '选择项目目录'} onClick={pick}>
                  <FolderOpen />
                  <span>{dir?.split(/[\\/]/).at(-1) || '打开目录'}</span>
                  {!dir && <ChevronDown />}
                </button>
                {dir && (
                  <button
                    title="解除目录关联"
                    onClick={() => void perform(async () => save(await desktop<Preferences>('detach', thread)))}
                  >
                    <X />
                  </button>
                )}
                {!pid && (
                  <button onClick={() => attached.current?.click()}>
                    <Paperclip />
                    导入需求
                  </button>
                )}
                <div className="grow" />
                <button onClick={() => showPane('flow')}>
                  <GitFork />
                  {run ? '查看进度' : '流程预览'}
                </button>
              </div>
            </div>
          </main>
          {right && (
            <section className="inspector">
              <nav>
                {tabs.map(([id, label, Icon]) => (
                  <button
                    key={id}
                    title={label}
                    aria-label={label}
                    className={pane === id ? 'tab selected' : 'tab'}
                    onClick={() => showPane(id)}
                  >
                    <Icon />
                    <span>{label}</span>
                  </button>
                ))}
                <div className="grow" />
                <button title={wide ? '恢复分栏' : '展开面板'} onClick={() => setWide((v) => !v)}>
                  {wide ? <Minimize2 /> : <Maximize2 />}
                </button>
                <button title="关闭面板" onClick={closePane}>
                  <X />
                </button>
              </nav>
              <Engineer
                key={[pid, run?.id, dir, pane].join(':')}
                dir={dir}
                pick={pick}
                studio={studio}
                pane={pane}
                template={template}
                focus={focus}
                setFocus={setFocus}
              />
            </section>
          )}
        </div>
      </div>
      {request && (
        <Control
          req={request}
          dir={dir}
          template={template}
          busy={busy}
          dismiss={() => setRequest(undefined)}
          perform={perform}
          ask={ask}
          done={done}
        />
      )}
      {request && error && (
        <div className="dialogError" role="alert">
          {error}
          <button onClick={() => setError('')}>
            <X />
          </button>
        </div>
      )}
      {exit && (
        <div className="shade">
          <section className="confirm" role="dialog">
            <h3>退出 Taskflow？</h3>
            <p>退出会关闭本机控制器和正在运行的 CLI 会话。未发送的输入会丢失，进行中的工作可能中断。</p>
            <div className="end">
              <button onClick={() => setExit(false)}>返回</button>
              <button className="primary" onClick={() => void window.taskflow.close()}>
                退出
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
function Root({ prefs }: { prefs: Preferences }) {
  const [error, setError] = useState('');
  return (
    <RunProvider onBootstrapError={setError}>
      <App prefs={prefs} error={error} setError={setError} />
    </RunProvider>
  );
}
const root = createRoot(document.getElementById('root')!);
if (window.taskflow) {
  desktop<Preferences>('prefs')
    .then((prefs) => {
      if (prefs.selected) history.replaceState(null, '', '?project=' + encodeURIComponent(prefs.selected));
      root.render(<Root prefs={prefs} />);
    })
    .catch((e) => root.render(<p>{reason(e)}</p>));
} else
  root.render(
    <p>
      请使用 Taskflow Desktop 打开此页面。<a href="/">浏览器工作台</a>
    </p>,
  );

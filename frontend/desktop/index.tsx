import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  ArrowUpRight,
  ChevronDown,
  FileText,
  Files,
  FolderOpen,
  GitCompare,
  GitFork,
  MessageSquare,
  Pin,
  PinOff,
  MonitorPlay,
  Moon,
  PanelLeft,
  PanelRight,
  Paperclip,
  Plus,
  Search,
  Settings2,
  Square,
  SquarePen,
  Sun,
  TerminalSquare,
  SquareDashedBottomCode,
  Workflow,
  X,
  Maximize2,
  Minimize2,
  CircleAlert,
  RefreshCw,
  Zap,
  LibraryBig,
} from 'lucide-react';
import { RunProvider, useRunContext } from '../studio/RunContext';
import { StageBoard } from '../studio/stages/StageBoard';
import { studioApi, formatTime } from '../studio/api';
import { runStatusText } from '../studio/Sidebar';
import { HanserMark } from './HanserMark';
import {
  desktop,
  formatTokens,
  reason,
  labels,
  stageLabel,
  stageState,
  type ContextSnapshot,
  type ModelCatalog,
  type ModelSelection,
  type Preferences,
  type NativeSession,
  type Message,
  type ThemeMode,
} from './bridge';
import { Control, RunTools, type Intent, type Request } from './Actions';
import { Engineer, type Pane } from './Engineer';
import { MarkdownBody } from './MarkdownBody';
import { resolveSelectionInfo } from './ModelPicker';
import { planTitle, WorkflowControls } from './WorkflowControls';
import { ContextMeter } from './ContextMeter';
import { ChatMcpConnectCard, tryParseChatMcpIntent, type ChatMcpIntent, type ChatMcpResult } from './ChatMcpConnectCard';
import { Materials } from './materials/Materials';
import { Turn } from './assistant/Turn';
import { Grant } from './assistant/Grant';
import { useAssistant, type AgentTurn, type Upload } from './assistant/session';
import { Attachments, addUploads } from './assistant/Attachments';
import { ActivityButton } from './assistant/Activity';
import { useQuickChat } from './assistant/quick';
import { ChatOptions, SendNotice, MissingModel } from './assistant/ChatOptions';
import { Welcome, Ideas } from './Welcome';
import { CommandPalette, type CommandItem } from './CommandPalette';
import { Elapsed, ModelActivity, StageStrip, RunStats } from './RunActivity';
import './styles.css';
import { PanelDivider } from './PanelDivider';
import './workspace.css';
import './assistant/assistant.css';
import './assistant/chat.css';
import './hanser.css';

const primaryTabs = [
  ['files', '文件', Files],
  ['flow', '流程', Workflow],
  ['diff', '差异', GitCompare],
  ['preview', '预览', MonitorPlay],
] as const;

const utilityTabs = [
  ['terminal', '终端', TerminalSquare],
  ['cli', 'CLI', SquareDashedBottomCode],
] as const;

const tabs = [...primaryTabs, ...utilityTabs] as const;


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
  const agent = useAssistant(pid, setError, run ? run.id + '/' + status : undefined);
  const conversation = project?.source?.filename === '会话.md';
  const [prefs, save] = useState(initial);
  const [theme, setTheme] = useState<ThemeMode>(initial.theme === 'dark' ? 'dark' : 'light');
  const [modelSelection, setModelSelection] = useState<ModelSelection | undefined>(initial.modelSelection);
  const [teamSelection, setTeamSelection] = useState<ModelSelection | undefined>(initial.assistantSelection);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [catalogIssue, setCatalogIssue] = useState('');
  const [contextSnap, setContextSnap] = useState<ContextSnapshot | null>(null);
  const [draft, setDraft] = useState('');
  const [mode, setMode] = useState<'auto' | 'work' | 'ask'>('auto');
  const assistantSelection = useMemo<ModelSelection|undefined>(()=>{
    if (teamSelection) return teamSelection;
    if (modelSelection) {
      const { overrides, ...defaults } = modelSelection;
      const entries = Object.entries(overrides || {}).filter(([key]) => ['spec','planning','review'].includes(key));
      return entries.length ? { ...defaults, overrides: Object.fromEntries(entries) } : defaults;
    }
    if(!catalog||catalog.environment.configured||
      (catalog.specRoleBinding&&catalog.specRoleBinding!=='env'))return;
    const codex=catalog.localClis.find(c=>c.id==='codex-local'&&c.configured);
    if(codex)return {targetId:codex.id,model:codex.defaultModel||codex.model,executor:'native'};
    return modelSelection;
  },[catalog,modelSelection,teamSelection]);
  const proposalSelection = useMemo(() => {
    if (modelSelection) return modelSelection;
    if (assistantSelection) {
      const defaults = { ...assistantSelection };
      delete defaults.overrides;
      return defaults;
    }
    if (!catalog || catalog.environment.configured || (catalog.specRoleBinding && catalog.specRoleBinding !== 'env')) return;
    const nativeCli = catalog.localClis.find(c => (c.id === 'codex-local' || c.id === 'cli-agy') && c.configured);
    if (nativeCli) return { targetId: nativeCli.id, model: nativeCli.defaultModel || nativeCli.model, executor: 'native' as const };
    return modelSelection;
  }, [assistantSelection, catalog, modelSelection]);
  const [template, setTemplate] = useState<'standard' | 'fast'>('standard');
  const [left, setLeft] = useState(true);
  const [right, setRight] = useState(false);
  const [wide, setWide] = useState(false);
  const [panelWidth, setPanelWidth] = useState<number>();
  const [showSteps, setShowSteps] = useState(false);
  const [pane, setPane] = useState<Pane>('files');
  const [focus, setFocus] = useState('');
  const [openFilePath, setOpenFilePath] = useState('');
  const [palette, setPalette] = useState(false);
  const [materials, setMaterials] = useState(false);
  const [publication, setPublication] = useState<string>();
  const [scrolledUp, setScrolledUp] = useState(false);
  const [copied, setCopied] = useState('');
  const [dragging, setDragging] = useState(false);
  const [chatMcpIntent, setChatMcpIntent] = useState<ChatMcpIntent | null>(null);
  const [chatMcpResult, setChatMcpResult] = useState<ChatMcpResult | null>(null);
  const [uploads,setUploads]=useState<Upload[]>([]);
  const drafts = useRef(new Map<string, { text: string; file: string;uploads:Upload[] }>());
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [stream, setStream] = useState('');
  const [asking, setAsking] = useState(false);
  const [askStartedAt, setAskStartedAt] = useState('');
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
  const lock = useRef(false);
  const quick = useQuickChat({
    pid, runId: run?.id, folder: dir, active: mode === 'auto' && !agent.running && agent.ready,
    last: agent.turns.at(-1), catalog, selection: assistantSelection, uploads,
    initialLimit: initial.chatLimit, setError,
  });
  const inputText = draft.trim() || (mode === 'auto' && uploads.length
    ? quick.pending ? '已补充附件，请继续。' : '请阅读附件，简要说明内容和可以继续处理的事项。'
    : '');
  const canSend = !busy && !loading && !!inputText && (mode !== 'auto' || !!agent.running || !!quick.brief);

  const selectedModelInfo = useMemo(
    () => resolveSelectionInfo(catalog, modelSelection),
    [catalog, modelSelection],
  );

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const loadModels = useCallback(async () => {
    try {
      const next = await desktop<ModelCatalog>('models');
      setCatalog(next);
      setCatalogIssue('');
    } catch (error) {
      setCatalog(null);
      setCatalogIssue('无法加载模型配置。' + reason(error));
    }
  }, []);

  const loadContext = useCallback(() => {
    void desktop<ContextSnapshot>('context', {
      projectId: pid,
      runId: run?.id,
      selection: modelSelection,
    })
      .then((snap) => setContextSnap(snap))
      .catch(() => {});
  }, [pid, run?.id, modelSelection]);

  useEffect(() => {
    void loadModels();
  }, [loadModels]);

  useEffect(() => {
    loadContext();
  }, [loadContext, messages.length, run?.updatedAt, project?.currentSourceRevision]);

  const toggleTheme = () => {
    const next: ThemeMode = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    void desktop<Preferences>('setPrefs', { theme: next })
      .then((updated) => save(updated))
      .catch(() => {});
  };

  const updateModelSelection = (next: ModelSelection | null) => {
    setModelSelection(next ?? undefined);
    void desktop<Preferences>('setPrefs', { modelSelection: next })
      .then((updated) => save(updated))
      .catch(() => {});
  };
  const updateTeamSelection = (next: ModelSelection | null) => {
    const selection = next ?? { targetId: 'spec' };
    setTeamSelection(selection);
    void desktop<Preferences>('setPrefs', { assistantSelection: selection })
      .then(save)
      .catch((error) => setError(reason(error)));
  };

  const refreshModelsAndClis = async () => {
    await desktop('cli', { projectId: pid, op: 'refresh' });
    await loadModels();
    loadContext();
  };

  const showPane = (p: Pane, stage = '') => {
    setPane(p);
    setRight(true);
    setFocus(stage);
  };
  const closePane = () => {
    setWide(false);
    setRight(false);
  };
  function sidebar() {
    const hiddenByPanel = right && window.matchMedia('(max-width: 980px)').matches;
    if (hiddenByPanel) closePane();
    setLeft(hiddenByPanel || !left);
  }
  function restoreDraft(next?: string, submitted = false) {
    if (!submitted && (draft||uploads.length)) drafts.current.set(pid ?? '_new', { text: draft, file: sourceName,uploads });
    else drafts.current.delete(pid ?? '_new');
    const saved = drafts.current.get(next ?? '_new');
    setDraft(saved?.text ?? '');
    setSourceName(saved?.file ?? '');
    setUploads(saved?.uploads??[]);
    setScrolledUp(false);
  }
  const copyText = (id: string, text: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(id);
      window.setTimeout(() => setCopied(current => current === id ? '' : current), 1600);
    }).catch(() => setError('无法写入剪贴板，请手动选择文字复制。'));
  };
  function togglePin(id: string) {
    const pinned = prefs.pinned ?? [];
    const next = pinned.includes(id) ? pinned.filter(p => p !== id) : [id, ...pinned];
    void desktop<Preferences>('setPrefs', { pinned: next }).then(save).catch(e => setError(reason(e)));
  }
  async function perform(task: () => Promise<unknown>) {
    if (busy || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await task();
    } catch (e) {
      setError(reason(e));
    } finally {
      lock.current = false;
      setBusy(false);
      if (task === send || task === reviewSend || task === refreshModelsAndClis) requestAnimationFrame(() => {
        if (!document.querySelector('dialog[open], [role="dialog"]')) input.current?.focus();
      });
    }
  }
  const studio = () => void desktop('studio', thread).catch((e) => setError(reason(e)));
  const pick = () =>
    void perform(async () => {
      save(await desktop<Preferences>('pick', thread));
      showPane(pane === 'cli' && right ? 'cli' : 'files');
    });
  const refresh = async () => {
    await agent.refresh();
    const { projects: list } = await studioApi.listProjects();
    ctx.setProjects(list);
    if (pid && list.some((p) => p.id === pid)) await ctx.loadProject(pid, run?.id);
    else if (pid) {
      ctx.setProject(null);
      ctx.setAutomatic(null);
    }
    await loadModels();
    loadContext();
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
          draft.trim() || uploads.length || agent.running ||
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
    setShowSteps(false);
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
    const transcript = bottom.current?.closest('.transcript');
    if (!transcript) return;
    const follow = () => {
      if (following.current) transcript.scrollTop = transcript.scrollHeight;
    };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(transcript.firstElementChild!);
    observer.observe(transcript);
    return () => observer.disconnect();
  }, [pid, run?.id]);
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (materials || agent.request || e.isComposing || request || exit || busy || palette || document.querySelector('dialog[open]') || (e.target instanceof Element && e.target.closest('.xterm'))) return;
      if (e.ctrlKey && e.key === 'b') {
        e.preventDefault();
        sidebar();
      }
      if (e.ctrlKey && e.key === 'k') {
        e.preventDefault();
        setPalette(true);
      }
      if (e.ctrlKey && e.key === 'n') {
        e.preventDefault();
        newSession();
      }
      if (e.ctrlKey && e.key === 'l') {
        e.preventDefault();
        input.current?.focus();
      }
      if (e.key === 'Escape' && !document.querySelector('.deskPopover')) closePane();
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  });
  async function switchProject(id: string, inherit = false, chat = false) {
    const current = await ctx.loadProject(id);
    restoreDraft(id, inherit);
    following.current = true;
    if (!inherit) setTemplate(current?.workflowTemplate ?? 'standard');
    save(await desktop<Preferences>('select', { projectId: id, inherit }));
    if (!inherit) setMode('auto');
    if (chat || (!inherit && !current)) closePane();
    else showPane('flow');
    setWide(false);
  }
  function newSession() {
    if (busy) return;
    ctx.setProject(null);
    ctx.setAutomatic(null);
    restoreDraft();
    setMode('auto');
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
  function open(action: Intent, text = '', proposal?:AgentTurn) {
    if (!pid) return;
    const latest = new Map(proposal?.routes?.map(row => [row.id, row] as const) ?? []);
    setError('');
    following.current = true;
    setRequest({
      action,
      projectId: pid,
      runId: run?.id,
      status,
      text,
      proposalId: proposal?.id,
      engineeringNode: proposal?.workflow?.nodeId,
      priorEngineering: Boolean(proposal?.developments?.length),
      independent: [...latest.values()].filter(row => row.kind !== 'development' && ['queued', 'blocked'].includes(row.status)
        && row.after.every(id => latest.get(id)?.status === 'passed')).map(({ id, goal }) => ({ id, goal })),
      template: proposal?.proposal?.template,
      workflow: Boolean(proposal?.workflow),
      recommendedVersionId: proposal?.workflow?.recommended?.id,
      strategy: proposal?.workflow?.strategy,
      challenge:
        status === 'awaiting_prd_approval'
          ? ((ad?.prdApproval ?? run?.prdApproval)?.challengeId ?? undefined)
          : run?.pendingGateChallenge?.challengeId,
      revision: project?.sourceVersion?.revision ?? project?.currentSourceRevision,
    });
  }
  async function create(text: string, docx?: string, filename?: string, chat=false) {
    const title =
      (filename ?? sourceName).replace(/\.(md|txt|docx)$/i, '') ||
      text.split(/[\n。！？]/)[0].replace(/^#{1,6}\s+/u, '').trim().slice(0, 32) ||
      '新项目';
    const { project: p } = await studioApi.createProject({
      filename: chat?'会话.md':filename || sourceName || '需求.md',
      name: title,
      ...(docx ? { fileBase64: docx } : { content: text }),
    });
    const { projects: list } = await studioApi.listProjects();
    ctx.setProjects(list);
    await switchProject(p.id, true,chat);
    return p.id;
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
  async function importInputs(files:File[]){
    if(!files.length)return;
    if(mode==='auto'){
      setUploads(await addUploads(uploads,files));
      requestAnimationFrame(()=>input.current?.focus());
    }else if(files.length===1&&/\.(md|txt|docx)$/i.test(files[0].name))await importFile(files[0]);
    else throw Error('请选择一份 Markdown、TXT 或 DOCX 需求文档。');
  }
  async function reviewSend() {
    if (!inputText || busy || loading) return;
    const projectId = pid ?? await create(inputText, undefined, undefined, true);
    agent.setGrant({ projectId, text: inputText, uploads, cap: quick.cap,
      readOnly: quick.readOnly, workers: quick.workers, execute: quick.execute });
  }
  function canResumeDirectly(turn: AgentTurn) {
    if (turn.workflow) return false;
    const info = quick.brief;
    return !!info && !quick.pending && !turn.external && !turn.calls.some(c => c.unknown)
      && info.workers === turn.workers && info.readOnly === turn.readOnly
      && info.compute === turn.compute && info.execute === !!turn.execute && info.contribute === turn.contribute;
  }
  function resumeTurn(turn: AgentTurn) {
    if (!canResumeDirectly(turn)) {
      agent.setGrant({ projectId: turn.owner, text: turn.goal, existing: turn, cap: quick.cap });
      return;
    }
    void perform(async () => {
      const next = await quick.resume(turn);
      following.current = true;
      agent.merge(next);
    });
  }
  async function submitAutoChat(text: string) {
    try {
      const owner = pid ?? await create(text, undefined, undefined, true);
      agent.merge(await quick.submit(owner, text));
      setDraft('');
      setSourceName('');
      setUploads([]);
      following.current = true;
    } catch (error) {
      setDraft(text);
      setUploads(uploads);
      throw error;
    }
  }
  async function send() {
    if (!canSend) return;
    const text = inputText;
    following.current = true;
    setRole('');
    if (agent.running) {
      await agent.control('steer',text);
      setDraft('');
      return;
    }
    if (mode === 'auto') {
      if (!quick.pending && uploads.length === 0) {
        const mcpDetected = await tryParseChatMcpIntent(text, dir);
        if (mcpDetected) {
          setChatMcpIntent(mcpDetected);
          setChatMcpResult(null);
          setDraft('');
          return;
        }
      }
      await submitAutoChat(text);
      return;
    }
    if (!pid) {
      await create(text);
      return;
    }
    if (mode === 'ask') {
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
  async function prepareDevelopment(turn:AgentTurn) {
    if(!pid||!project||!turn.proposal)return;
    if (turn.proposal.runId) {
      await ctx.loadProject(pid, turn.proposal.runId);
      await agent.refresh();
      setFocus(turn.workflow?.report?.phase || '');
      showPane('flow');
      return;
    }
    const text=turn.proposal.request;
    if (turn.developments?.length && turn.workflow && turn.status === 'approval') {
      open('start', text, turn);
      return;
    }
    if(run){
      const action=await desktop<Intent>('route',thread);
      if(action==='inspect')throw Error('请先核对当前软件运行状态。');
      open(action,text,turn);
      return;
    }
    open('start',text,turn);
  }
  async function ask(text: string) {
    setRequest(undefined);
    setAskStartedAt(new Date().toISOString());
    setAsking(true);
    setStream('');
    setDraft('');
    setMessages((prev) => [
      ...prev,
      { text, id: 'pending', role: 'user', time: new Date().toISOString(), runId: run?.id },
    ]);
    try {
      await desktop('ask', {
        ...thread,
        text,
        confirmed: true,
        ...(modelSelection ? { selection: modelSelection } : {}),
      });
    } catch (e) {
      setDraft(text);
      throw e;
    } finally {
      setAsking(false);
      setStream('');
      setMessages(await desktop<Message[]>('history', thread));
      loadContext();
    }
  }
  async function done(text: string, id?: string) {
    if (!pid) return;
    if (request?.action !== 'pause') setPending('');
    await note(text, true, id);
    await ctx.loadProject(pid, id);
    if (request?.proposalId && id && request.action !== 'pause') {
      try{
        agent.merge(await desktop<AgentTurn>('assistant',{verb:'link',projectId:pid,id:request.proposalId,runId:id}));
        setMode('auto');
      }catch(e){setError('开发流程已提交，关联记录失败。'+reason(e));}
    }
    ctx.setProjects((await studioApi.listProjects()).projects);
    showPane('flow');
  }

  const pinned = prefs.pinned ?? [];
  const historyItems = [...projects].sort((a, b) =>
    Number(pinned.includes(b.id)) - Number(pinned.includes(a.id)) ||
    (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt));
  const projectName = dir?.split(/[\\/]/).at(-1);
  const source = project?.source?.content ?? project?.source?.text ?? '';
  const traces = run?.nodeTraces ?? ad?.nodeTraces ?? {};
  const phase = run?.pendingHumanNodeId ?? ad?.phase ?? run?.currentNodeId ?? '';
  const failedTest = phase === 'acceptance' && status === 'failed' && !run?.workflowGraph?.nodes?.some(n => n.id === phase)
    ? ['review', 'e2e_test', 'api_test'].find(id => traces[id]?.status === 'failed')
    : undefined;
  const active = failedTest ?? phase;
  const attemptLimit = /^Reached max coding attempts \((\d+)\) without passing independent acceptance\.$/u.exec(ad?.error ?? '');
  const approval = ad?.prdApproval ?? run?.prdApproval;
  const isMeetingDecision = status === 'awaiting_prd_approval' ||
    (status === 'awaiting_human' && (run?.pendingHumanNodeId ?? run?.currentNodeId) === 'meeting');
  const meeting = traces.meeting?.meetingAudit;
  const prd = ad?.meeting?.prd ?? meeting?.prd;
  const blockers = meeting?.blockers ?? [];
  const issues = prd?.openIssues ?? [];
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
  const nodeName = (id: string, title?: string) =>
    run?.workflowGraph?.nodes?.find(n => n.id === id)?.title || title || stageLabel(id);
  const agents = Object.values(traces).filter((t) => t.status !== 'pending' && t.status !== 'skipped')
    .map(t => ({ ...t, title: nodeName(t.nodeId, t.title),
      status: stageState(t.nodeId, active, status, t.status) }));
  const currentAgent = agents.find((t) => t.nodeId === role);
  const log =
    run?.events
      ?.filter((e) => relevant(e.message))
      .filter((e, i, rows) => rows[i - 1]?.message !== e.message)
      .slice(-3) ?? [];

  const installedCliCount = catalog?.localClis.filter((c) => c.installed).length ?? 0;
  const controls = {
    catalog, selection: modelSelection, busy, repository: Boolean(dir),
    onSelect: updateModelSelection, onRefresh: refreshModelsAndClis,
    onOpenSettings: () => void desktop('settings').catch((e) => setError(reason(e))),
    onOpenRoles: () => void desktop('roles').catch((e) => setError(reason(e))),
  };

  const teamControls = { ...controls, selection: assistantSelection, assistant: true, onSelect: updateTeamSelection };
  const commands: CommandItem[] = [
    { label: '新建会话', icon: SquarePen, keys: 'Ctrl N', run: newSession },
    { label: '打开目录', icon: FolderOpen, run: pick },
    { label: '资料创作', icon: LibraryBig, run: () => setMaterials(true) },
    { label: '聚焦输入框', icon: MessageSquare, keys: 'Ctrl L', run: () => input.current?.focus() },
    ...tabs.map(([id, label, icon]) => ({ label: '打开' + label, icon, run: () => showPane(id) })),
    { label: '模型设置', icon: Settings2, run: controls.onOpenSettings },
    { label: '分配角色', icon: GitFork, run: controls.onOpenRoles },
    { label: '切换主题', icon: theme === 'dark' ? Sun : Moon, run: toggleTheme },
    { label: '完整工作台', icon: Workflow, run: studio },
  ];
  const steer = async (session: NativeSession, text: string) => {
    const row = await desktop<Message>('nativeSteer', { ...thread, sessionId: session.id, text });
    setMessages(prev => [...prev, row]);
    following.current = true;
  };

  return (
    <div className={'desk' + (wide && right ? ' expanded' : '')}>
      {left && (
        <aside inert={materials||!!agent.request}>
          <div className="brand drag">
            <HanserMark size={28} />
            <div className="brandText">
              <span>HANSER</span>
              <small>Agent Harness</small>
            </div>
          </div>
          <button className="new" onClick={newSession} disabled={busy}>
            <SquarePen />
            新建会话<kbd>Ctrl N</kbd>
          </button>
          <button className="sideAction" onClick={() => setPalette(true)} disabled={busy}>
            <Search />
            搜索项目<kbd>Ctrl K</kbd>
          </button>
          <div className="sideHeading">
            <span>项目会话</span><span>{projects.length || ''}</span>
          </div>
          <div className="scroll sessions">
            {historyItems.map((p) => (
              <div key={p.id}>
                <div className="sessionRow">
                <button
                  title={p.name}
                  className={'row session ' + (pid === p.id && !role ? 'chosen' : '')}
                  disabled={busy}
                  onClick={() => {
                    setRole('');
                    void perform(() => switchProject(p.id));
                  }}
                >
                  {pinned.includes(p.id) ? <Pin /> : <MessageSquare />}
                  <span>{p.name}</span>
                  {(pid === p.id ? ctx.isRunActive||agent.running : p.latestRunStatus === 'running') && <i className="dot" />}
                </button>
                <button type="button" className="pinProject" aria-label={(pinned.includes(p.id) ? '取消置顶 ' : '置顶 ') + p.name}
                  title={pinned.includes(p.id) ? '取消置顶' : '置顶项目'} onClick={() => togglePin(p.id)}>
                  {pinned.includes(p.id) ? <PinOff /> : <Pin />}
                </button>
                </div>
                {pid === p.id && agents.length > 0 && (
                  <button className="toggleThreads" aria-expanded={showSteps} onClick={() => setShowSteps(v => !v)}>
                    <ChevronDown /><span>执行记录</span><small>{agents.length}</small>
                  </button>
                )}
                {pid === p.id && showSteps && agents.length > 0 && (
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
              <p>在这里继续之前的任务</p>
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
              {installedCliCount > 0 && (
                <span className="sideCountPill" aria-hidden="true">
                  {installedCliCount}
                </span>
              )}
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
      <div className="main" inert={materials||!!agent.request}>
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
          <button
            title={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
            aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
            onClick={toggleTheme}
          >
            {theme === 'dark' ? <Sun /> : <Moon />}
          </button>
          <button title="刷新项目" onClick={() => void perform(refresh)}>
            <RefreshCw />
          </button>
          <button title="打开完整工作台" onClick={studio}>
            <Workflow />
          </button>
          <button
            className={right ? 'active panelToggleBtn' : 'panelToggleBtn'}
            title="切换工程面板"
            onClick={() => (right ? closePane() : showPane(pane))}
          >
            <PanelRight />
            <span>{right ? '收起' : '工作栏'}</span>
          </button>
        </header>
        <div className="split">
          <main className={!project ? 'startPage' : 'projectPage'}
            onDragOver={event => {
              if (!event.dataTransfer.types.includes('Files')) return;
              event.preventDefault();
              if ((!pid||mode==='auto') && !busy&&!agent.running) setDragging(true);
            }}
            onDragLeave={event => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
            }}
            onDrop={event => {
              event.preventDefault();
              setDragging(false);
              if ((pid&&mode!=='auto')||busy||agent.running)return;
              const files=Array.from(event.dataTransfer.files);
              void perform(()=>importInputs(files));
            }}
          >
            {dragging && <div className="dragDocument"><FileText />{mode==='auto'?'松开以添加附件':'松开以导入需求文档'}</div>}
            {!project ? (
              <Welcome loading={loading} repo={projectName} />
            ) : (
              <div
                className="scroll transcript"
                onClickCapture={e => {
                  if (!(e.target instanceof Element) || !e.target.closest('.agentTurn summary, .agentEvidence button')) return;
                  const el = e.currentTarget;
                  following.current = false;
                  requestAnimationFrame(() => {
                    if (!el.isConnected) return;
                    following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
                    setScrolledUp(!following.current);
                  });
                }}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
                  setScrolledUp(!following.current);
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
                      {!conversation&&<><div className="user sourceText">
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
                        <HanserMark size={22} />
                        <span>HANSER</span>
                      </div>
                      {!run && (
                        <div className="reply">需求已经保存。你可以继续补充，也可以确认流程后开始开发。</div>
                      )}
                      </>}
                      {conversation&&agent.ready&&!agent.turns.length&&!busy&&<div className="agentPending">
                        <p>任务草稿已保存，尚未发送给模型。</p>
                        <button onClick={()=>{setDraft(source);input.current?.focus();}}>取回草稿</button>
                      </div>}
                      {[...messages.filter(m=>!m.runId||m.runId===run?.id),...agent.turns]
                        .sort((a,b)=>('created' in a?a.created:a.time).localeCompare('created' in b?b.created:b.time))
                        .map(m=>'goal' in m?
                          <Turn key={m.id} turn={m} disabled={busy||!!agent.running&&agent.running.id!==m.id}
                            refresh={()=>void perform(agent.refresh)}
                            resume={()=>resumeTurn(m)}
                            resumeLabel={canResumeDirectly(m) ? '继续 · 最多 ' + quick.cap + ' 次' : undefined}
                            reply={mode==='auto' && m.id===quick.pending?.id ? text=>{
                              setDraft(text); input.current?.focus();
                            }:undefined}
                            control={verb=>void perform(()=>agent.control(verb))}
                            materials={id=>{setPublication(id);setMaterials(true);}}
                            develop={turn=>void perform(()=>prepareDevelopment(turn))}
                            onInspectInPane={path=>{setOpenFilePath(path);showPane('files');}}
                            onOpenGraph={()=>showPane('flow')}
                            error={setError}/>
                          :(
                          <div key={m.id} className={'message ' + m.role}>
                            {m.role === 'assistant' && (
                              <div className="speaker">
                                <HanserMark size={22} />
                                <span>项目主管</span>
                                {m.providerName && <span className="speakerProv">{m.providerName}</span>}
                                {m.model && <small className="speakerModel">{m.model}</small>}
                                {m.reasoningEffort && (
                                  <span className="speakerEffort">{m.reasoningEffort}</span>
                                )}
                              </div>
                            )}
                            {m.role === 'assistant' ? (
                              <MarkdownBody text={m.text} />
                            ) : (
                              m.text
                            )}
                            {m.role === 'assistant' && (
                              <div className="msgFoot">
                                <button className="copyReply" title={copied === m.id ? '已复制' : '复制回复'}
                                  onClick={() => copyText(m.id, m.text)}>{copied === m.id ? <Check /> : <Copy />}</button>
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
                                {m.usage && (
                                  <div className="usageRow">
                                    <small className="usage">
                                      输入 {m.usage.inputTokens ?? '未知'} · 输出 {m.usage.outputTokens ?? '未知'} tokens
                                    </small>
                                    {m.usage.cacheReadTokens != null && m.usage.cacheReadTokens > 0 && (
                                      <span className="usageCachePill" title="本次提示词缓存命中">
                                        <Zap />
                                        缓存读取 {formatTokens(m.usage.cacheReadTokens)}
                                      </span>
                                    )}
                                    {m.usage.cacheWriteTokens != null && m.usage.cacheWriteTokens > 0 && (
                                      <span className="usageWritePill" title="本次提示词缓存写入">
                                        缓存写入 {formatTokens(m.usage.cacheWriteTokens)}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        ))}
                      {asking && (
                        <div className="message assistant isStreaming">
                          <div className="speaker">
                            <HanserMark size={22} />
                            <span>项目主管</span>
                            <span className="speakerProv">{selectedModelInfo.providerLabel}</span>
                            <small className="speakerModel">{selectedModelInfo.shortLabel}</small>
                            <small><Elapsed since={askStartedAt} title="主管回复用时" /></small>
                          </div>
                          {stream ? <MarkdownBody text={stream} /> : <p className="thinkingPulse">正在分析项目上下文…</p>}
                        </div>
                      )}
                    </>
                  )}
                  {run && (
                    <div className={'activity state-' + status}>
                      <div className="activityHead">
                        <strong>
                          <i className={'point ' + status} />
                          {labels[status] ?? runStatusText(run, ad)}
                          {active && active !== status && status !== 'completed'
                            ? ' · ' + (run.workflowGraph?.nodes?.find(n => n.id === active)?.title ?? stageLabel(active)) : ''}
                        </strong>
                        {ctx.isRunActive && (
                          <small className="syncTag">
                            <Elapsed since={traces[active]?.startedAt} />
                            {ctx.sseConnected ? '实时同步' : '定期同步'}
                          </small>
                        )}
                      </div>
                      <StageStrip run={run} active={active} runStatus={status} traces={traces} onOpen={id => showPane('flow', id)} />
                      <div className="runMeta">
                        {run.modelSelection && <span>{planTitle(run.modelSelection)}</span>}
                        <RunStats key={run.id} run={run} automatic={ad} />
                      </div>
                      {ctx.isRunActive && run.modelSelection &&
                        <ModelActivity key={run.id} projectId={run.projectId} runId={run.id} onSteer={steer} />}
                      {status === 'completed' && run.executionMode === 'brownfield' && (
                        <div className="repoResult">
                          <p>{[traces.api_test?.status === 'passed' && '仓库测试通过',
                            traces.review?.status === 'passed' && '独立审查通过',
                            run.gitBranch && '候选分支已就绪'].filter(Boolean).join('，')}。</p>
                          {run.gitBranch && <button title="复制分支名称" onClick={() => copyText('branch', run.gitBranch!)}>
                            <GitFork /><code>{run.gitBranch}</code>{copied === 'branch' ? <Check /> : <Copy />}
                          </button>}
                        </div>
                      )}
                      {Boolean(run.brownfieldDiff?.changedFiles?.length) && (
                        <button className="runChanges" onClick={() => showPane('diff')}>
                          <GitCompare />{run.brownfieldDiff?.changedFiles?.length} 个文件有改动
                          <span>{run.brownfieldDiff?.headCommitSha?.slice(0, 7)}</span>
                          <span>查看差异</span>
                        </button>
                      )}
                      {ad?.progress?.message && <p>{ad.progress.message}</p>}
                      {ad?.error && (
                        <div className="runIssue">
                          <CircleAlert />
                          <div><strong>{attemptLimit ? `已完成 ${attemptLimit[1]} 轮编码，独立验收仍未通过。请查看评审阻塞项。` : ad.error}</strong>
                            {ad.error.includes('API 基础地址') && <p>上次运行缺少可用的 API 配置。选择本机 Codex 或有效的 API，再从出错步骤返工。</p>}
                          </div>
                          <button title="复制错误" onClick={() => copyText('issue', ad.error || '')}>
                            {copied === 'issue' ? <Check /> : <Copy />}
                          </button>
                        </div>
                      )}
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
                      {isMeetingDecision && (
                        <div className="decision">
                          <strong>待确认{approval?.round ? '第 ' + approval.round + ' 轮' : ''}需求</strong>
                          {prd?.executiveSummary && <p>{prd.executiveSummary}</p>}
                          {prd?.inScope?.map((item) => (
                            <details key={item.id}>
                              <summary>{item.id} · {item.title}</summary>
                              <p>{item.requirement}</p>
                            </details>
                          ))}
                          {(blockers.length > 0 || issues.length > 0) && (
                            <details className="issues" open={blockers.length > 0}>
                              <summary>待核对 {blockers.length + issues.length} 项</summary>
                              {blockers.map((item, i) => <p key={i}>{item}</p>)}
                              {issues.map((item) => <p key={item.id}>{item.title} · {item.detail}</p>)}
                            </details>
                          )}
                        </div>
                      )}
                      {ctx.awaiting && <p>点击「查看详情」核对完整内容。可直接输入修订要求，或批准继续。</p>}
                    </div>
                  )}
                  {run?.coordination && <StageBoard run={run} key={run.id}/>}
                  {(!conversation||!!run||mode==='work')&&<div className="controls">
                    <RunTools open={(a) => open(a, a === 'retry' ? pending : '')} studio={studio} />
                  </div>}
                  {pending && status === 'paused' && <p className="pendingHint">补充要求已保留。选择「返工」可带入本次意见。</p>}
                  <div ref={bottom} />
                </div>
              </div>
            )}
            <div className={'composerArea' + (mode === 'auto' ? ' chatFirst' : '')}>
              {project && scrolledUp && <button className="jumpLatest" title="滚动到最新消息" onClick={() => {
                following.current = true;
                bottom.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
              }}><ArrowDown /></button>}
              {error && !request && (
                <div className="problem">
                  <CircleAlert />
                  <span>{error}</span>
                  <button aria-label="关闭提示" onClick={() => setError('')}>
                    <X />
                  </button>
                </div>
              )}
              {mode==='auto' && !agent.running && catalogIssue &&
                <div className="quickError" role="alert"><span>{catalogIssue}</span>
                  <button disabled={busy} onClick={()=>void loadModels()}>重新加载</button></div>}
              {mode==='auto' && !agent.running && <MissingModel quick={quick} catalog={catalog}
                refresh={()=>void perform(refreshModelsAndClis)}
                settings={controls.onOpenSettings} chooseCodex={()=>{
                  const cli=catalog?.localClis.find(c=>c.id==='codex-local'&&c.configured);
                  if(cli) updateTeamSelection({targetId:cli.id,model:cli.defaultModel||cli.model,executor:'native'});
                }}/>}
              <ChatMcpConnectCard
                intent={chatMcpIntent}
                result={chatMcpResult}
                onDismiss={() => { setChatMcpIntent(null); setChatMcpResult(null); }}
                onSendAsChat={rawText => {
                  setChatMcpIntent(null);
                  setChatMcpResult(null);
                  void perform(() => submitAutoChat(rawText));
                }}
                onCompleted={res => {
                  setChatMcpIntent(null);
                  setChatMcpResult(res);
                }}
              />
              <div className="composer">
                {mode==='auto' && (quick.pending||quick.detached) && <div className="replyContext">
                  <span>{quick.pending?'回答上一条提问':'作为新任务发送'}</span>
                  <button disabled={busy} onClick={()=>{
                    if(quick.pending) quick.skip(); else quick.restore();
                    input.current?.focus();
                  }}>{quick.pending?'改为新任务':'回到追问'}</button>
                </div>}
                {mode==='auto'&&<Attachments files={uploads}
                  remove={name=>setUploads(old=>old.filter(f=>f.path!==name))}
                  toggleTest={name=>setUploads(old=>old.map(f=>f.path===name?{...f,acceptance:!f.acceptance}:f))}
                />}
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
                  aria-describedby={mode==='auto'&&!agent.running?'send-notice':undefined}
                  rows={3}
                  value={draft}
                  disabled={busy}
                  maxLength={agent.running ? 4000 : quick.pending || (pid && mode!=='auto') ? 16000 : 100000}
                  placeholder={
                    agent.running ? '追加要求，下一步会据此调整…' : mode==='auto'
                      ? quick.pending?'直接回答，或补充文件…':pid?'接着聊，或说说下一件事…':dir?'想让我帮你处理这个目录里的什么？':'告诉我想做什么，或把文件拖进来…'
                      : !pid
                      ? dir ? '描述想为这个仓库做的修改…' : '描述你的需求，或拖入一份需求文档…'
                      : mode === 'ask'
                        ? '询问项目进度、架构方案、问题原因或变更影响…'
                        : !run
                          ? '继续补充需求…'
                          : '提出修改要求，或向主管提问…'
                  }
                  onChange={(e) => setDraft(e.target.value)}
                  onPaste={(e) => {
                    if(mode !== 'auto' || agent.running || !e.clipboardData.files.length) return;
                    e.preventDefault();
                    const files=Array.from(e.clipboardData.files);
                    void perform(()=>importInputs(files));
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      if (!e.repeat && canSend) void perform(send);
                    }
                  }}
                />
                <div className="tools">
                  {(!pid||mode==='auto')&&!agent.running && (
                    <>
                      <input
                        hidden
                        type="file"
                        ref={attached}
                        multiple={mode==='auto'}
                        accept={mode==='auto'?undefined:'.md,.txt,.docx'}
                        onChange={(e) => {
                          const files=Array.from(e.target.files??[]);
                          e.target.value = '';
                          void perform(()=>importInputs(files));
                        }}
                      />
                      <button className="composerIconBtn" title={mode==='auto'?'添加附件':'导入需求文档'} disabled={busy} onClick={() => attached.current?.click()}>
                        <Plus />
                      </button>
                    </>
                  )}
                  {!agent.running && (
                    <select
                      className="composerSelect"
                      aria-label="对话模式"
                      disabled={busy||!!uploads.length}
                      value={mode}
                      onChange={(e) => setMode(e.target.value as 'auto' | 'work' | 'ask')}
                    >
                      <option value="auto">主管调度</option>
                      <option value="work">{run ? '调整当前运行' : pid ? '补充需求' : '直接启动工程'}</option>
                      {pid&&<option value="ask">咨询主管</option>}
                    </select>
                  )}
                  <WorkflowControls {...(mode === 'auto' ? teamControls : controls)} busy={busy || !!agent.running} />
                  {mode==='auto' && !agent.running && <ChatOptions quick={quick} catalog={catalog}
                    disabled={busy||!agent.ready} canReview={!!inputText&&!busy&&!loading} custom={()=>void perform(reviewSend)}/>}
                  <div className="grow" />
                  {mode==='auto'?<ActivityButton key={pid} turns={agent.turns}/>:<ContextMeter snapshot={contextSnap} onRefresh={loadContext} />}
                  {agent.running&&!draft.trim()?(
                    <button className="send isStop" title="暂停当前任务" onClick={()=>void perform(()=>agent.control('pause'))}><Square/></button>
                  ):asking ? (
                    <button className="send isStop" title="停止回复" onClick={() => void desktop('cancel', thread)}>
                      <Square />
                    </button>
                  ) : (
                    <button
                      className="send"
                      title="发送 (Enter)"
                      aria-label={agent.running?'追加要求':'发送'}
                      disabled={!canSend}
                      onClick={() => void perform(send)}
                    >
                      <ArrowUp />
                    </button>
                  )}
                </div>
              </div>
              <div className="under">
                <button title={dir || '选择项目目录'} disabled={!!agent.running} onClick={pick}>
                  <FolderOpen />
                  <span>{dir?.split(/[\\/]/).at(-1) || '打开目录'}</span>
                  {!dir && <ChevronDown />}
                </button>
                {dir && !agent.running && (
                  <button
                    title="解除目录关联"
                    onClick={() => void perform(async () => save(await desktop<Preferences>('detach', thread)))}
                  >
                    <X />
                  </button>
                )}
                {mode==='auto'&&<button onClick={()=>setMaterials(true)} aria-label="资料创作" title="使用本地资料工具，无需模型"><LibraryBig/>离线资料工具</button>}
                {mode!=='auto'&&dir && !run && <span className="repoFlow" title="使用独立工作树执行项目测试、审查并交付候选分支">仓库流程</span>}
                {mode!=='auto'&&((!dir && !run) || ad?.canIterate) && (
                  <select className="composerSelect" aria-label="工作流" value={template}
                    onChange={e => setTemplate(e.target.value as 'standard' | 'fast')}>
                    <option value="standard">标准流程</option>
                    <option value="fast">快速流程</option>
                  </select>
                )}
                {!pid && mode!=='auto' && <button className="attachText" onClick={() => attached.current?.click()}><Paperclip />导入需求</button>}
                <div className="grow" />
                {mode==='auto' && !agent.running && <SendNotice quick={quick} catalog={catalog}/>}
                {(mode!=='auto'||run)&&<button onClick={() => showPane('flow')}>
                  <GitFork />
                  {run ? '查看进度' : '流程预览'}
                </button>}
              </div>
              {!project && !dir && !loading && <Ideas onPick={text => {
                setDraft(text);
                setSourceName('');
                input.current?.focus();
              }} />}
            </div>
          </main>
          {right && (
            <>
            {!wide && <PanelDivider width={panelWidth} onChange={setPanelWidth} />}
            <section className="inspector" style={panelWidth && !wide ? {width: 'clamp(320px, ' + panelWidth + 'px, 100% - 412px)'} : undefined}>
              <nav className="inspectorNav">
                <div className="inspectorTabs" role="tablist" aria-label="右侧工作栏">
                  {primaryTabs.map(([id, label, Icon]) => {
                    const count =
                      id === 'files'
                        ? new Set(agent.turns.flatMap((t) => t.files.map((f) => f.path))).size
                        : 0;
                    return (
                      <button
                        key={id}
                        title={id === 'flow' ? '编排任务图与流程' : label}
                        aria-label={label}
                        className={pane === id ? 'tab selected' : 'tab'}
                        onClick={() => showPane(id)}
                      >
                        <Icon />
                        <span>{label}</span>
                        {count > 0 && <em className="tabCount">{count}</em>}
                      </button>
                    );
                  })}
                </div>
                <div className="grow" />
                <div className="inspectorUtils">
                  {utilityTabs.map(([id, label, Icon]) => (
                    <button
                      key={id}
                      title={label}
                      aria-label={label}
                      className={pane === id ? 'tab utilTab selected' : 'tab utilTab'}
                      onClick={() => showPane(id)}
                    >
                      <Icon />
                    </button>
                  ))}
                  <span className="navSep" aria-hidden="true" />
                  <button title={wide ? '恢复分栏' : '展开面板'} onClick={() => setWide((v) => !v)}>
                    {wide ? <Minimize2 /> : <Maximize2 />}
                  </button>
                  <button title="关闭面板" onClick={closePane}>
                    <X />
                  </button>
                </div>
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
                turns={agent.turns}
                openFilePath={openFilePath}
                onClearOpenFile={() => setOpenFilePath('')}
                onShowPane={showPane}
                onInspectFile={(path) => {
                  setOpenFilePath(path);
                  showPane('files');
                }}
                onUseForChat={(sel) => {
                  if (mode === 'auto') updateTeamSelection(sel);
                  else updateModelSelection(sel);
                  closePane();
                  input.current?.focus();
                }}
                onCatalogRefresh={() => void loadModels()}
              />
            </section>
            </>
          )}
        </div>
      </div>
      {agent.request&&<Grant request={agent.request} folder={dir} runId={run?.id} controls={teamControls}
        pick={pick}
        cancel={()=>{if(!agent.request?.existing){setDraft(agent.request?.text??'');setUploads(agent.request?.uploads??[]);}agent.setGrant(undefined);}}
        started={t=>{agent.merge(t);agent.setGrant(undefined);if(!agent.request?.existing){setDraft('');setSourceName('');setUploads([]);}following.current=true;}}/>}
      {materials && (
        <Materials key={dir||prefs.materialsDir} folder={dir||prefs.materialsDir} projectId={pid} useProject={!!dir} initialRun={publication}
          pick={async () => {setPublication(undefined);save(await desktop<Preferences>('pick',thread));}} controls={controls}
          close={() => {setMaterials(false);setPublication(undefined);void agent.refresh();}} toggleTheme={toggleTheme} dark={theme === 'dark'} />
      )}
      {palette && (
        <CommandPalette commands={commands} projects={historyItems}
          onProject={id => void perform(() => switchProject(id))} dismiss={() => setPalette(false)} />
      )}
      {request && (
        <Control
          req={request}
          controls={request.proposalId?{...controls,selection:proposalSelection}:controls}
          dir={dir}
          template={request.template??template}
          modelSummary={
            selectedModelInfo.kind !== 'unset'
              ? `${selectedModelInfo.providerLabel} · ${selectedModelInfo.modelLabel}`
              : undefined
          }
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
      if (prefs.theme === 'dark') document.documentElement.dataset.theme = 'dark';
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

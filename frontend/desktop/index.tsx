import { unityIntent } from '../../lib/runtime/unity-intent.mjs';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  CircleAlert,
  Copy,
  Download,
  FileText,
  Files,
  FolderOpen,
  History,
  Inbox,
  Trash2,
  GitCompare,
  GitFork,
  Maximize2,
  MessageSquare,
  Minimize2,
  Moon,
  PanelLeft,
  PanelRight,
  Pause,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  Square,
  SquareDashedBottomCode,
  SquarePen,
  Sun,
  TerminalSquare,
  Users,
  Workflow,
  X,
  Zap,
} from 'lucide-react';
import { RunProvider, useRunContext } from '../studio/RunContext';
import { studioApi, formatTime } from '../studio/api';
import { HanserMark } from './HanserMark';
import { SessionHistory, type HistoryTarget } from './SessionHistory';
import {
  desktop,
  formatTokens,
  reason,
  labels,
  stageLabel,
  type ContextSnapshot,
  type ModelCatalog,
  type ModelSelection,
  type Preferences,
  type Message,
  type ThemeMode,
} from './bridge';
import { Control, type Intent, type Request } from './Actions';
import { Engineer, type Pane } from './Engineer';
import { MarkdownBody } from './MarkdownBody';
import { resolveSelectionInfo } from './ModelPicker';
import { HarnessToolPicker } from './HarnessToolPicker';
import { ContextCacheBar } from './ContextCacheBar';
import { StudioMode } from './StudioMode';
import { ChatMcpConnectCard, preflightChatMcp, type ChatMcpIntent, type ChatMcpResult } from './ChatMcpConnectCard';
import { Materials } from './materials/Materials';
import { Turn } from './assistant/Turn';
import { Grant } from './assistant/Grant';
import { useAssistant, type AgentTurn, type Upload } from './assistant/session';
import { Attachments, addUploads } from './assistant/Attachments';
import { useQuickChat } from './assistant/quick';
import { MissingModel } from './assistant/ChatOptions';
import { Welcome, Ideas } from './Welcome';
import { CommandPalette, type CommandItem } from './CommandPalette';
import { TranscriptNavigator } from './TranscriptNavigator';
import { Elapsed } from './RunActivity';
import { PanelDivider } from './PanelDivider';
import type { WorkbenchInboxItem } from '../studio/types';
import './styles.css';
import './workspace.css';
import './assistant/assistant.css';
import './assistant/chat.css';
import './hanser.css';

const primaryTabs = [
  ['files', '文件', Files],
  ['flow', '编排', Workflow],
  ['diff', '改动', GitCompare],
  ['bots', '班底', Users],
] as const;

const utilityTabs = [
  ['inbox', '收件箱', Inbox],
  ['terminal', '终端', TerminalSquare],
  ['cli', 'CLI', SquareDashedBottomCode],
] as const;

const tabs = [...primaryTabs, ...utilityTabs] as const;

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
  const [historyTarget,setHistoryTarget]=useState<HistoryTarget>();
  const [theme, setTheme] = useState<ThemeMode>(initial.theme === 'dark' ? 'dark' : 'light');
  const [surface, setSurface] = useState<'chat' | 'studio'>('chat');
  const [modelSelection, setModelSelection] = useState<ModelSelection | undefined>(initial.modelSelection);
  const [teamSelection, setTeamSelection] = useState<ModelSelection | undefined>(initial.assistantSelection);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [catalogIssue, setCatalogIssue] = useState('');
  const [contextSnap, setContextSnap] = useState<ContextSnapshot | null>(null);
  const [draft, setDraft] = useState('');

  const assistantSelection = useMemo<ModelSelection | undefined>(() => {
    if (teamSelection) return teamSelection;
    if (modelSelection) {
      const { overrides, ...defaults } = modelSelection;
      const entries = Object.entries(overrides || {}).filter(([key]) => ['spec', 'planning', 'review'].includes(key));
      return entries.length ? { ...defaults, overrides: Object.fromEntries(entries) } : defaults;
    }
    if (
      !catalog ||
      catalog.environment.configured ||
      (catalog.specRoleBinding && catalog.specRoleBinding !== 'env')
    )
      return;
    const codex = catalog.localClis.find((c) => c.id === 'codex-local' && c.configured);
    if (codex) return { targetId: codex.id, model: codex.defaultModel || codex.model, executor: 'native' };
    const localCli = catalog.localClis.find((c) => (c.id === 'cli-opencode' || c.id === 'cli-agy') && c.configured);
    if (localCli) return { targetId: localCli.id, model: localCli.defaultModel || localCli.model, executor: 'managed' };
    return modelSelection;
  }, [catalog, modelSelection, teamSelection]);

  const proposalSelection = useMemo(() => {
    if (modelSelection) return modelSelection;
    if (teamSelection) {
      const defaults = { ...teamSelection };
      delete defaults.overrides;
      return defaults;
    }
    if (
      !catalog ||
      catalog.environment.configured ||
      (catalog.specRoleBinding && catalog.specRoleBinding !== 'env')
    )
      return;
    const nativeCli = catalog.localClis.find(
      (c) => (c.id === 'codex-local' || c.id === 'cli-agy' || c.id === 'cli-opencode') && c.configured,
    );
    if (nativeCli) {
      return { targetId: nativeCli.id, model: nativeCli.defaultModel || nativeCli.model, executor: 'native' as const };
    }
    return modelSelection;
  }, [catalog, modelSelection, teamSelection]);

  const [template, setTemplate] = useState<'standard' | 'fast'>('standard');
  const [left, setLeft] = useState(true);
  const [right, setRight] = useState(false);
  const [wide, setWide] = useState(false);
  const [panelWidth, setPanelWidth] = useState<number>();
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
  const [uploads, setUploads] = useState<Upload[]>([]);
  const drafts = useRef(new Map<string, { text: string; file: string; uploads: Upload[] }>());
  const [busy, setBusy] = useState(false);
  const [preparingUnity, setPreparingUnity] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [stream, setStream] = useState('');
  const [asking, setAsking] = useState(false);
  const [askStartedAt, setAskStartedAt] = useState('');
  const [request, setRequest] = useState<Request>();
  const [exit, setExit] = useState(false);
  const [sourceName, setSourceName] = useState('');
  const [pending, setPending] = useState('');
  const [loading, setLoading] = useState(true);
  const [inboxCount, setInboxCount] = useState(0);
  const dir = prefs.folders[pid || '_new'];
  const attached = useRef<HTMLInputElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const following = useRef(true);
  const directChatTurns = useRef(new Set<string>());
  const autoLaunchedTurns = useRef(new Set<string>());
  const prev = useRef({ id: run?.id, status });
  const thread = { projectId: pid, runId: run?.id };
  const lock = useRef(false);

  const quick = useQuickChat({
    pid,
    runId: run?.id,
    folder: dir,
    active: !agent.running && agent.ready,
    last: agent.turns.at(-1),
    catalog,
    selection: assistantSelection,
    uploads,
    initialLimit: initial.chatLimit,
    setError,
  });

  const inputText =
    draft.trim() ||
    (uploads.length
      ? quick.pending
        ? '已补充附件，请继续。'
        : '请阅读附件，简要说明内容和可以继续处理的事项。'
      : '');
  const canSend = !busy && !loading && !!inputText && (!!agent.running || !!quick.brief);

  const selectedModelInfo = useMemo(
    () => resolveSelectionInfo(catalog, assistantSelection ?? modelSelection),
    [catalog, assistantSelection, modelSelection],
  );

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const loadModels = useCallback(async () => {
    try {
      const next = await desktop<ModelCatalog>('models');
      setCatalog(next);
      setCatalogIssue('');
    } catch (err) {
      setCatalog(null);
      setCatalogIssue('无法加载模型配置。' + reason(err));
    }
  }, []);

  const loadContext = useCallback(() => {
    void desktop<ContextSnapshot>('context', {
      projectId: pid,
      runId: run?.id,
      selection: assistantSelection ?? modelSelection,
    })
      .then((snap) => setContextSnap(snap))
      .catch(() => {});
  }, [pid, run?.id, assistantSelection, modelSelection]);

  useEffect(() => {
    void loadModels();
  }, [loadModels]);

  useEffect(() => {
    let live = true;
    const pollInbox = () => {
      void studioApi.getWorkbenchInbox()
        .then(res => { if (live) setInboxCount(res.counts.total); })
        .catch(() => {});
    };
    pollInbox();
    const timer = window.setInterval(pollInbox, 20_000);
    return () => { live = false; window.clearInterval(timer); };
  }, [pid, run?.updatedAt, status]);

  const handleNavigateInbox = (item: WorkbenchInboxItem) => {
    void perform(async () => {
      if (item.projectId !== pid) {
        await switchProject(item.projectId, false, true);
      }
      if (item.runId && item.runId !== run?.id) {
        await ctx.selectRun(item.runId);
      }
      if (item.kind === 'ticket') {
        showPane('bots');
      } else if (item.kind === 'merge') {
        setSurface('studio');
      } else {
        showPane('flow', item.stageId || '');
      }
    });
  };

  const totalTurnCalls = useMemo(
    () => agent.turns.reduce((sum, t) => sum + t.calls.length, 0),
    [agent.turns],
  );
  const runTelemetryCalls =
    ad?.usage?.calls ??
    run?.automaticDelivery?.usage?.calls ??
    (run?.contextTelemetry as { callCount?: number } | null)?.callCount ??
    0;

  useEffect(() => {
    loadContext();
  }, [
    loadContext,
    messages.length,
    agent.turns.length,
    totalTurnCalls,
    runTelemetryCalls,
    run?.updatedAt,
    project?.currentSourceRevision,
  ]);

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
      .catch((err) => setError(reason(err)));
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
    if (!submitted && (draft || uploads.length)) drafts.current.set(pid ?? '_new', { text: draft, file: sourceName, uploads });
    else drafts.current.delete(pid ?? '_new');
    const saved = drafts.current.get(next ?? '_new');
    setDraft(saved?.text ?? '');
    setSourceName(saved?.file ?? '');
    setUploads(saved?.uploads ?? []);
    setScrolledUp(false);
  }

  const copyText = (id: string, text: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(id);
        window.setTimeout(() => setCopied((current) => (current === id ? '' : current)), 1600);
      })
      .catch(() => setError('无法写入剪贴板，请手动复制。'));
  };

  function togglePin(id: string) {
    const pinned = prefs.pinned ?? [];
    const next = pinned.includes(id) ? pinned.filter((p) => p !== id) : [id, ...pinned];
    void desktop<Preferences>('setPrefs', { pinned: next })
      .then(save)
      .catch((e) => setError(reason(e)));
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
      setPreparingUnity(false);
      setBusy(false);
      if (task === send || task === reviewSend || task === refreshModelsAndClis) {
        requestAnimationFrame(() => {
          if (!document.querySelector('dialog[open], [role="dialog"]')) input.current?.focus();
        });
      }
    }
  }

  const openStudioWindow = () => void desktop('studio', thread).catch((e) => setError(reason(e)));
  const switchToStudio = () => setSurface('studio');

  const pick = () =>
    void perform(async () => {
      save(await desktop<Preferences>('pick', thread));
      if (surface === 'chat') showPane(pane === 'cli' && right ? 'cli' : 'files');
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
          draft.trim() ||
          uploads.length ||
          agent.running ||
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
  }, [pid, run?.id, surface]);

  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (
        materials ||
        agent.request ||
        e.isComposing ||
        request ||
        exit ||
        busy ||
        palette ||
        document.querySelector('dialog[open]') ||
        (e.target instanceof Element && e.target.closest('.xterm'))
      )
        return;
      if (e.ctrlKey && e.key === 'b' && surface === 'chat') {
        e.preventDefault();
        sidebar();
      }
      if (e.ctrlKey && e.key === 'k' && surface === 'chat') {
        e.preventDefault();
        setPalette(true);
      }
      if (e.ctrlKey && e.key === 'n') {
        e.preventDefault();
        setSurface('chat');
        newSession();
      }
      if (e.ctrlKey && e.key === 'l' && surface === 'chat') {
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
    if (chat || (!inherit && !current)) closePane();
    else showPane('flow');
    setWide(false);
  }

  function newSession() {
    if (busy) return;
    ctx.setProject(null);
    ctx.setAutomatic(null);
    restoreDraft();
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

  function open(action: Intent, text = '', proposal?: AgentTurn) {
    if (!pid) return;
    const latestMap = new Map(proposal?.routes?.map((row) => [row.id, row] as const) ?? []);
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
      independent: [...latestMap.values()]
        .filter(
          (row) =>
            row.kind !== 'development' &&
            ['queued', 'blocked'].includes(row.status) &&
            row.after.every((id) => latestMap.get(id)?.status === 'passed'),
        )
        .map(({ id, goal }) => ({ id, goal })),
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

  async function create(text: string, docx?: string, filename?: string, chat = false) {
    const title =
      (filename ?? sourceName).replace(/\.(md|txt|docx)$/i, '') ||
      text
        .split(/[\n。！？]/)[0]
        .replace(/^#{1,6}\s+/u, '')
        .trim()
        .slice(0, 32) ||
      '新项目';
    const { project: p } = await studioApi.createProject({
      filename: chat ? '会话.md' : filename || sourceName || '需求.md',
      name: title,
      ...(docx ? { fileBase64: docx } : { content: text }),
    });
    const { projects: list } = await studioApi.listProjects();
    ctx.setProjects(list);
    await switchProject(p.id, true, chat);
    return p.id;
  }

  async function importInputs(files: File[]) {
    if (!files.length) return;
    setUploads(await addUploads(uploads, files));
    requestAnimationFrame(() => input.current?.focus());
  }

  async function reviewSend() {
    if (!inputText || busy || loading) return;
    const projectId = pid ?? (await create(inputText, undefined, undefined, true));
    agent.setGrant({
      projectId,
      text: inputText,
      uploads,
      cap: quick.cap,
      readOnly: quick.readOnly,
      workers: quick.workers,
      execute: quick.execute,
    });
  }

  function canResumeDirectly(turn: AgentTurn) {
    if (turn.workflow) return false;
    const info = quick.brief;
    return (
      !!info &&
      !quick.pending &&
      !turn.external &&
      !turn.calls.some((c) => c.unknown) &&
      info.workers === turn.workers &&
      info.readOnly === turn.readOnly &&
      info.compute === turn.compute &&
      info.execute === !!turn.execute &&
      info.contribute === turn.contribute
    );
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
      const owner = pid ?? (await create(text, undefined, undefined, true));
      const created = await quick.submit(owner, text);
      directChatTurns.current.add(created.id);
      agent.merge(created);
      setDraft('');
      setSourceName('');
      setUploads([]);
      following.current = true;
    } catch (err) {
      setDraft(text);
      setUploads(uploads);
      throw err;
    }
  }

  async function launchDevelopmentDirect(turn: AgentTurn) {
    if (!pid || !project || !turn.proposal || turn.proposal.runId) return;
    let startFrom = (await studioApi.getProject(pid)).project;
    ctx.setProject(startFrom);
    const currentSource = startFrom.source?.content ?? startFrom.source?.text ?? '';
    const proposalText = turn.proposal.request.trim();
    const priorEngineering = Boolean(turn.developments?.length);
    const proposed =
      startFrom.source?.filename === '会话.md' || priorEngineering
        ? proposalText
        : `${currentSource}\n\n本次补充要求\n${proposalText}`;
    if (proposed && proposed.trim().replaceAll('\r\n', '\n') !== currentSource.trim().replaceAll('\r\n', '\n')) {
      const rev = startFrom.sourceVersion?.revision ?? startFrom.currentSourceRevision;
      const gen = startFrom.sourceVersion?.generation ?? startFrom.sourceGeneration;
      if (!rev || gen == null) throw Error('缺少会话版本，请刷新。');
      await studioApi.updateSource(pid, rev, gen, '需求.md', proposed);
      startFrom = (await studioApi.getProject(pid)).project;
      ctx.setProject(startFrom);
      const verifiedSource = startFrom.source?.content ?? startFrom.source?.text ?? '';
      if (verifiedSource.trim().replaceAll('\r\n', '\n') !== proposed.trim().replaceAll('\r\n', '\n')) {
        throw Error('需求已变化，未启动开发。请刷新后核对。');
      }
    }
    const revision = startFrom.sourceVersion?.revision ?? startFrom.currentSourceRevision;
    const generation = startFrom.sourceVersion?.generation ?? startFrom.sourceGeneration;
    setPreparingUnity(Boolean(dir && unityIntent(proposed)));
    const repo = dir ? (await studioApi.inspectGitRepo(dir, {autoInit:true,bootstrapRequest:proposed})).repo : null;
    setPreparingUnity(false);
    const selectedTemplate = repo ? 'standard' : (turn.proposal.template ?? 'standard');
    const adaptive = !repo && selectedTemplate === 'standard';
    const requirePrdApproval = false;
    const selection = proposalSelection ?? { targetId: 'spec' };
    const repository = repo ? { targetRepoPath: repo.repoPath, sourceCommit: repo.sourceCommit } : {};
    const assistantTicket = turn.workflow
      ? await desktop<{ turnId: string; ticket: string }>('assistant', {
          projectId: pid,
          id: turn.id,
          verb: 'prepareDevelopment',
          folder: dir,
          revision,
          generation,
          mode: repo ? 'brownfield' : 'greenfield',
          nodeId: turn.workflow.nodeId,
          adaptive,
          template: selectedTemplate,
          modelSelection: selection,
          requirePrdApproval,
          ...repository,
        })
      : undefined;
    const { run: created } = await studioApi.startRun(pid, {
      expectedSourceRevision: revision,
      expectedSourceGeneration: generation,
      assistantTicket,
      modelUsageConfirmed: true,
      modelSelection: selection,
      workflowTemplate: selectedTemplate,
      requirePrdApproval,
      ...(repo ? { executionMode: 'brownfield', ...repository } : {}),
    });
    await ctx.loadProject(pid, created.id);
    try {
      agent.merge(
        await desktop<AgentTurn>('assistant', { verb: 'link', projectId: pid, id: turn.id, runId: created.id }),
      );
    } catch (e) {
      setError('开发流程已启动，关联记录失败。' + reason(e));
    }
    ctx.setProjects((await studioApi.listProjects()).projects);
    showPane('flow');
  }

  useEffect(() => {
    const activeRunInFlight = Boolean(
      run && !['completed', 'failed', 'stopped', 'interrupted', 'interrupted_recoverable'].includes(status || ''),
    );
    if (!pid || !project || busy || loading || request || activeRunInFlight) return;
    const pendingProposal = agent.turns.find(
      (t) =>
        t.status === 'approval' &&
        t.proposal &&
        !t.proposal.runId &&
        !t.disconnected &&
        directChatTurns.current.has(t.id) &&
        !autoLaunchedTurns.current.has(t.id),
    );
    if (!pendingProposal) return;
    autoLaunchedTurns.current.add(pendingProposal.id);
    void perform(() => launchDevelopmentDirect(pendingProposal));
  }, [agent.turns, pid, project, busy, loading, request, run, status, dir]);

  async function send() {
    if (!canSend) return;
    const text = inputText;
    following.current = true;
    if (agent.running) {
      await agent.control('steer', text);
      setDraft('');
      return;
    }
    if (!quick.pending) {
      const mcpDetected = await preflightChatMcp(text, dir);
      if (mcpDetected) {
        setChatMcpIntent(mcpDetected);
        setChatMcpResult(null);
        setDraft('');
        return;
      }
    }
    await submitAutoChat(text);
  }

  async function prepareDevelopment(turn: AgentTurn) {
    if (!pid || !project || !turn.proposal) return;
    if (turn.proposal.runId) {
      await ctx.loadProject(pid, turn.proposal.runId);
      await agent.refresh();
      setFocus(turn.workflow?.report?.phase || '');
      showPane('flow');
      return;
    }
    const text = turn.proposal.request;
    if (turn.developments?.length && turn.workflow && turn.status === 'approval') {
      open('start', text, turn);
      return;
    }
    if (run) {
      const action = await desktop<Intent>('route', thread);
      if (action === 'inspect') throw Error('请先核对当前软件运行状态。');
      open(action, text, turn);
      return;
    }
    open('start', text, turn);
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
      try {
        agent.merge(
          await desktop<AgentTurn>('assistant', { verb: 'link', projectId: pid, id: request.proposalId, runId: id }),
        );
      } catch (e) {
        setError('开发流程已提交，关联记录失败。' + reason(e));
      }
    }
    ctx.setProjects((await studioApi.listProjects()).projects);
    showPane('flow');
  }

  const pinned = prefs.pinned ?? [];
  const trashed=prefs.trashed ?? [];
  const deletedItems=projects.filter(p=>trashed.includes(p.id));
  const historyItems = projects.filter(p=>!trashed.includes(p.id)).sort(
    (a, b) =>
      Number(pinned.includes(b.id)) - Number(pinned.includes(a.id)) ||
      (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt),
  );
  const projectName = dir?.split(/[\\/]/).at(-1);
  const source = project?.source?.content ?? project?.source?.text ?? '';
  const traces = ad?.nodeTraces ?? run?.nodeTraces ?? {};
  const phase = run?.pendingHumanNodeId ?? ad?.phase ?? run?.currentNodeId ?? '';
  const failedTest =
    phase === 'acceptance' && status === 'failed' && !run?.workflowGraph?.nodes?.some((n) => n.id === phase)
      ? ['review', 'e2e_test', 'api_test'].find((id) => traces[id]?.status === 'failed')
      : undefined;
  const active = failedTest ?? phase;
  const activeStageTitle =
    run?.workflowGraph?.nodes?.find((n) => n.id === active)?.title || (active ? stageLabel(active) : '');
  const latestSseMsg = [...ctx.sseEvents]
    .reverse()
    .find((e) => e.runId === run?.id && e.message && e.message !== '节点白盒轨迹已更新')?.message;
  const liveDockMsg = latestSseMsg || ad?.progress?.message || ad?.error || '';
  const isAnythingLive = Boolean(agent.running || ctx.isRunActive);

  const installedCliCount = catalog?.localClis.filter((c) => c.installed).length ?? 0;
  const controls = {
    catalog,
    selection: modelSelection,
    busy,
    repository: Boolean(dir),
    onSelect: updateModelSelection,
    onRefresh: refreshModelsAndClis,
    onOpenSettings: () => void desktop('settings').catch((e) => setError(reason(e))),
    onOpenRoles: () => void desktop('roles').catch((e) => setError(reason(e))),
  };
  const teamControls = { ...controls, selection: assistantSelection, assistant: true, onSelect: updateTeamSelection };

  const commands: CommandItem[] = [
    { label: '新建会话', icon: SquarePen, keys: 'Ctrl N', run: () => { setSurface('chat'); newSession(); } },
    { label: surface === 'chat' ? '切换到工作台视图' : '切换到对话视图', icon: Workflow, run: () => setSurface((s) => (s === 'chat' ? 'studio' : 'chat')) },
    { label: '打开目录', icon: FolderOpen, run: pick },
    { label: '聚焦输入框', icon: MessageSquare, keys: 'Ctrl L', run: () => { setSurface('chat'); input.current?.focus(); } },
    ...tabs.map(([id, label, icon]) => ({ label: '打开' + label, icon, run: () => { setSurface('chat'); showPane(id); } })),
    { label: '模型设置', icon: Settings2, run: controls.onOpenSettings },
    { label: '分配角色', icon: GitFork, run: controls.onOpenRoles },
    { label: '切换主题', icon: theme === 'dark' ? Sun : Moon, run: toggleTheme },
    { label: '独立窗口打开工作台', icon: ArrowUpRight, run: openStudioWindow },
  ];

  const diffCount = run?.brownfieldDiff?.changedFiles?.length ?? 0;
  const visibleMessages = messages
    .filter((m) => !m.runId || m.runId === run?.id)
    .filter((m) => m.role !== 'event');
  const showRunDock = Boolean(
    run &&
      (ctx.isRunActive ||
        ctx.awaiting ||
        ['paused', 'failed', 'stopped', 'interrupted', 'interrupted_recoverable'].includes(status)),
  );
  const showCompletedStrip = Boolean(
    run && status === 'completed' && (diffCount > 0 || ad?.downloadReady),
  );

  return (
    <div className={'desk' + (wide && right && surface === 'chat' ? ' expanded' : '') + (surface === 'studio' ? ' isStudioMode' : '')}>
      {left && surface === 'chat' && (
        <aside inert={materials || !!agent.request}>
          <div className="brand drag">
            <HanserMark size={24} />
            <span>HANSER</span>
          </div>
          <button className="new" onClick={newSession} disabled={busy}>
            <SquarePen />
            新建会话<kbd>Ctrl N</kbd>
          </button>
          <button className="sideAction" onClick={() => setPalette(true)} disabled={busy}>
            <Search />
            搜索<kbd>Ctrl K</kbd>
          </button>
          <button
            className="sideAction"
            onClick={() => showPane('inbox')}
            disabled={busy}
            data-testid="desktop-inbox-trigger"
          >
            <Inbox />
            收件箱
            {inboxCount > 0 && (
              <span className="sideCountPill" aria-label={`${inboxCount} 项待处理`}>
                {inboxCount}
              </span>
            )}
          </button>
          <div className="sideHeading">
            <span>会话 {historyItems.length}</span>
            <button className="showTrash" type="button" title="会话回收站" aria-label="会话回收站"
              disabled={busy} onClick={()=>setHistoryTarget('trash')}><Trash2/>回收站{deletedItems.length ? ' '+deletedItems.length : ''}</button>
          </div>
          <div className="scroll sessions">
            {historyItems.map((p) => {
              const folderLabel = prefs.folders[p.id]?.split(/[\\/]/).at(-1);
              const isRunningRow =
                p.latestRunStatus === 'running' || (pid === p.id && (ctx.isRunActive || Boolean(agent.running)));
              return (
                <div key={p.id} className="sessionRow">
                  <button
                    title={p.name + (folderLabel ? ` · ${folderLabel}` : '')}
                    className={'row session ' + (pid === p.id ? 'chosen' : '')}
                    disabled={busy}
                    onClick={() => {
                      void perform(() => switchProject(p.id, false, true));
                    }}
                  >
                    {pinned.includes(p.id) ? <Pin /> : <MessageSquare />}
                    <span className="sessionLabelStack">
                      <span className="sessionNameText">{p.name}</span>
                      {folderLabel && <small className="sessionFolderTag">{folderLabel}</small>}
                    </span>
                    {isRunningRow && <i className="dot" />}
                  </button>
                  <button
                    type="button"
                    className="pinProject"
                    aria-label={(pinned.includes(p.id) ? '取消置顶 ' : '置顶 ') + p.name}
                    title={pinned.includes(p.id) ? '取消置顶' : '置顶'}
                    onClick={() => togglePin(p.id)}
                  >
                    {pinned.includes(p.id) ? <PinOff /> : <Pin />}
                  </button>
                  <button type="button" className="pinProject trashProject" title={isRunningRow?'请先暂停运行':'删除会话'}
                    disabled={busy || isRunningRow} aria-label={'删除会话 '+p.name} onClick={()=>setHistoryTarget(p)}><Trash2/></button>
                </div>
              );
            })}
            {!historyItems.length && <p className="sideEmpty">暂无历史会话</p>}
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

      <div className="main" inert={materials || !!agent.request}>
        <header className="bar drag">
          {surface === 'chat' ? (
            <button title="切换侧栏 (Ctrl+B)" onClick={() => sidebar()}>
              <PanelLeft />
            </button>
          ) : (
            <div className="studioBrandCompact">
              <HanserMark size={20} />
              <span>HANSER</span>
            </div>
          )}

          <b className="barTitle">{project?.name ?? '新会话'}</b>

          {surface === 'chat' && run && ctx.sortedRuns.length > 1 && (
            <select
              aria-label="选择运行"
              disabled={busy}
              value={run.id}
              onChange={(e) => {
                const id = e.target.value;
                void perform(async () => {
                  await ctx.selectRun(id);
                  setFocus('');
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

          {/* Dual-mode Surface Switcher: Chat Harness <-> Web Studio */}
          <div className="surfaceSwitch" role="tablist" aria-label="界面形态切换">
            <button
              type="button"
              role="tab"
              aria-selected={surface === 'chat'}
              className={surface === 'chat' ? 'isActive' : ''}
              onClick={() => setSurface('chat')}
            >
              <MessageSquare />
              <span>对话</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={surface === 'studio'}
              className={surface === 'studio' ? 'isActive' : ''}
              onClick={() => setSurface('studio')}
            >
              <Workflow />
              <span>工作台</span>
            </button>
          </div>

          <div className="grow" />

          {surface === 'chat' && (
            <ContextCacheBar
              snapshot={contextSnap}
              turns={agent.turns}
              run={run}
              automatic={ad}
              onRefresh={loadContext}
            />
          )}

          <button
            title={theme === 'dark' ? '浅色主题' : '深色主题'}
            aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
            onClick={toggleTheme}
          >
            {theme === 'dark' ? <Sun /> : <Moon />}
          </button>

          <button title="刷新" onClick={() => void perform(refresh)}>
            <RefreshCw />
          </button>

          {surface === 'studio' ? (
            <button title="独立窗口打开工作台" onClick={openStudioWindow}>
              <ArrowUpRight />
            </button>
          ) : (
            <button
              className={right ? 'active panelToggleBtn' : 'panelToggleBtn'}
              title="切换右侧工作栏"
              onClick={() => (right ? closePane() : showPane(isAnythingLive ? 'flow' : pane))}
            >
              <PanelRight />
              <span>{right ? '收起' : '工作栏'}</span>
              {isAnythingLive && !right && <i className="dot" aria-hidden="true" />}
            </button>
          )}
        </header>

        {surface === 'studio' ? (
          <StudioMode onFallback={() => setSurface('chat')} />
        ) : (
          <div className="split">
            <main
              className={!project ? 'startPage' : 'projectPage'}
              onDragOver={(event) => {
                if (!event.dataTransfer.types.includes('Files')) return;
                event.preventDefault();
                if (!busy && !agent.running) setDragging(true);
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setDragging(false);
                if (busy || agent.running) return;
                const files = Array.from(event.dataTransfer.files);
                void perform(() => importInputs(files));
              }}
            >
              {dragging && (
                <div className="dragDocument">
                  <FileText />
                  松开以添加附件
                </div>
              )}

              {!project ? (
                <Welcome loading={loading} repo={projectName} />
              ) : (
                <div style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                <TranscriptNavigator
                  messages={visibleMessages}
                  turns={agent.turns}
                  onInspectFile={(path) => {
                    setOpenFilePath(path);
                    showPane('files');
                  }}
                />
                <div
                  className="scroll transcript"
                  onClickCapture={(e) => {
                    if (!(e.target instanceof Element) || !e.target.closest('.agentTurn summary, .agentEvidence button'))
                      return;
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
                    {!conversation && !agent.turns.length && !visibleMessages.length && source && (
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
                    )}
                    {conversation && agent.ready && !agent.turns.length && !visibleMessages.length && !busy && source && (
                      <div className="agentPending">
                        <p>草稿已保存</p>
                        <button
                          onClick={() => {
                            setDraft(source);
                            input.current?.focus();
                          }}
                        >
                          取回草稿
                        </button>
                      </div>
                    )}
                    {[...visibleMessages, ...agent.turns]
                      .sort((a, b) => ('created' in a ? a.created : a.time).localeCompare('created' in b ? b.created : b.time))
                      .map((m) =>
                        'goal' in m ? (
                          <Turn
                            key={m.id}
                            turn={m}
                            disabled={busy || (!!agent.running && agent.running.id !== m.id)}
                            refresh={() => void perform(agent.refresh)}
                            resume={() => resumeTurn(m)}
                            resumeLabel={canResumeDirectly(m) ? '继续' : undefined}
                            reply={
                              m.id === quick.pending?.id
                                ? (text) => {
                                    setDraft(text);
                                    input.current?.focus();
                                  }
                                : undefined
                            }
                            control={(verb) => void perform(() => agent.control(verb))}
                            materials={(id) => {
                              setPublication(id);
                              setMaterials(true);
                            }}
                            develop={(turn) => void perform(() => prepareDevelopment(turn))}
                            onInspectInPane={(path) => {
                              setOpenFilePath(path);
                              showPane('files');
                            }}
                            onOpenGraph={() => showPane('flow')}
                            onQuoteReply={(quoted) => {
                              setDraft((prev) => (prev.trim() ? `${prev.trim()}\n\n${quoted}` : quoted));
                              input.current?.focus();
                            }}
                            error={setError}
                          />
                        ) : (
                          <div key={m.id} id={'msg-' + m.id} className={'message ' + m.role}>
                            {m.role === 'assistant' && (
                              <div className="speaker">
                                <HanserMark size={20} />
                                <span>HANSER</span>
                                {m.model && <small className="speakerModel">{m.model}</small>}
                              </div>
                            )}
                            {m.role === 'assistant' ? <MarkdownBody text={m.text} /> : m.text}
                            {m.role === 'assistant' && (
                              <div className="msgFoot">
                                <button
                                  className="copyReply"
                                  title={copied === m.id ? '已复制' : '复制'}
                                  onClick={() => copyText(m.id, m.text)}
                                >
                                  {copied === m.id ? <Check /> : <Copy />}
                                </button>
                                {m.usage && (
                                  <div className="usageRow">
                                    <small className="usage mono">
                                      {formatTokens(m.usage.inputTokens)} in / {formatTokens(m.usage.outputTokens)} out
                                    </small>
                                    {m.usage.cacheReadTokens != null && m.usage.cacheReadTokens > 0 && (
                                      <span className="usageCachePill mono">
                                        <Zap />
                                        {formatTokens(m.usage.cacheReadTokens)}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        ),
                      )}
                    {asking && (
                      <div className="message assistant isStreaming">
                        <div className="speaker">
                          <HanserMark size={20} />
                          <span>HANSER</span>
                          <small className="speakerModel">{selectedModelInfo.shortLabel}</small>
                          <small>
                            <Elapsed since={askStartedAt} />
                          </small>
                        </div>
                        {stream ? <MarkdownBody text={stream} /> : <p className="thinkingPulse">正在思考…</p>}
                      </div>
                    )}
                    <div ref={bottom} />
                  </div>
                </div>
                </div>
              )}

              <div className="composerArea chatFirst">
                {project && scrolledUp && (
                  <button
                    className="jumpLatest"
                    title="滚动到底部"
                    onClick={() => {
                      following.current = true;
                      bottom.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
                    }}
                  >
                    <ArrowDown />
                  </button>
                )}

                {preparingUnity && !request && (
                  <div role="status" style={{padding:'8px 16px',fontSize:14}}>
                    正在准备 Unity 工程。空目录首次导入可能需要几分钟，完成后自动开始开发。
                  </div>
                )}
                {error && !request && (
                  <div className="problem">
                    <CircleAlert />
                    <span>{error}</span>
                    <button aria-label="关闭提示" onClick={() => setError('')}>
                      <X />
                    </button>
                  </div>
                )}

                {!agent.running && catalogIssue && (
                  <div className="quickError" role="alert">
                    <span>{catalogIssue}</span>
                    <button disabled={busy} onClick={() => void loadModels()}>
                      重新加载
                    </button>
                  </div>
                )}

                {!agent.running && (
                  <MissingModel
                    quick={quick}
                    catalog={catalog}
                    refresh={() => void perform(refreshModelsAndClis)}
                    settings={controls.onOpenSettings}
                    chooseCodex={() => {
                      const cli = catalog?.localClis.find((c) => c.id === 'codex-local' && c.configured);
                      if (cli)
                        updateTeamSelection({ targetId: cli.id, model: cli.defaultModel || cli.model, executor: 'native' });
                    }}
                  />
                )}

                <ChatMcpConnectCard
                  intent={chatMcpIntent}
                  result={chatMcpResult}
                  onDismiss={() => {
                    if (chatMcpIntent?.rawText && !draft.trim()) setDraft(chatMcpIntent.rawText);
                    setChatMcpIntent(null);
                    setChatMcpResult(null);
                  }}
                  onSendAsChat={(rawText) => {
                    setChatMcpIntent(null);
                    setChatMcpResult(null);
                    void perform(() => submitAutoChat(rawText));
                  }}
                  onCompleted={(res) => {
                    setChatMcpIntent(null);
                    setChatMcpResult(res);
                  }}
                  onOpenMcpSettings={() => void desktop('mcp').catch((e) => setError(reason(e)))}
                />

                {/* Compact single-line live status dock ONLY when an engineering run needs attention or is running */}
                {showRunDock && run && (
                  <div className={'harnessRunDock state-' + status}>
                    <i className={'point ' + status} />
                    <span className="dockMain">
                      <strong>
                        {labels[status] ?? status}
                        {activeStageTitle ? ` · ${activeStageTitle}` : ''}
                      </strong>
                      {liveDockMsg && <small title={liveDockMsg}>{liveDockMsg}</small>}
                    </span>
                    {ctx.isRunActive && (
                      <span className="dockTime mono">
                        <Elapsed since={traces[active]?.startedAt || run.createdAt} />
                      </span>
                    )}
                    <div className="dockActions">
                      {ctx.awaiting && (
                        <button type="button" className="dockPrimary" onClick={() => open('approve')}>
                          <Check />
                          批准继续
                        </button>
                      )}
                      {ctx.isRunActive && status === 'running' && (
                        <button
                          type="button"
                          disabled={run.pauseRequested}
                          onClick={() => open('pause')}
                          title="暂停"
                        >
                          <Pause />
                        </button>
                      )}
                      {['paused', 'failed', 'stopped', 'interrupted', 'interrupted_recoverable'].includes(status) && (
                        <button type="button" onClick={() => open('retry', pending)}>
                          <RotateCcw />
                          重试
                        </button>
                      )}
                      <button type="button" onClick={() => showPane('flow')}>
                        <GitFork />
                        编排进度
                      </button>
                    </div>
                  </div>
                )}

                {showCompletedStrip && run && (
                  <div className="harnessRunDock state-completed">
                    <i className="point completed" />
                    <span className="dockMain">
                      <strong>任务已完成</strong>
                      {run.gitBranch && <small className="mono">{run.gitBranch}</small>}
                    </span>
                    <div className="dockActions">
                      {diffCount > 0 && (
                        <button type="button" onClick={() => showPane('diff')}>
                          <GitCompare />
                          {diffCount} 处改动
                        </button>
                      )}
                      {ad?.downloadReady && (
                        <a
                          className="dockLink"
                          href={
                            '/api/projects/' +
                            encodeURIComponent(run.projectId) +
                            '/runs/' +
                            encodeURIComponent(run.id) +
                            '/automatic-delivery/download'
                          }
                          download
                        >
                          <Download />
                          导出
                        </a>
                      )}
                    </div>
                  </div>
                )}

                <div className="composer">
                  {(quick.pending || quick.detached) && (
                    <div className="replyContext">
                      <span>{quick.pending ? '回答上一条提问' : '作为新任务发送'}</span>
                      <button
                        disabled={busy}
                        onClick={() => {
                          if (quick.pending) quick.skip();
                          else quick.restore();
                          input.current?.focus();
                        }}
                      >
                        {quick.pending ? '改为新任务' : '回到追问'}
                      </button>
                    </div>
                  )}

                  <Attachments
                    files={uploads}
                    remove={(name) => setUploads((old) => old.filter((f) => f.path !== name))}
                    toggleTest={(name) =>
                      setUploads((old) => old.map((f) => (f.path === name ? { ...f, acceptance: !f.acceptance } : f)))
                    }
                  />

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
                    maxLength={agent.running ? 4000 : quick.pending ? 16000 : 100000}
                    placeholder={
                      agent.running
                        ? '追加要求…'
                        : quick.pending
                          ? '直接回答或补充文件…'
                          : dir
                            ? '描述想在这个目录里完成的任务…'
                            : '描述想做的事情，或拖入文件…'
                    }
                    onChange={(e) => setDraft(e.target.value)}
                    onPaste={(e) => {
                      if (agent.running || !e.clipboardData.files.length) return;
                      e.preventDefault();
                      const files = Array.from(e.clipboardData.files);
                      void perform(() => importInputs(files));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        if (!e.repeat && canSend) void perform(send);
                      }
                    }}
                  />

                  {/* Streamlined Harness Composer Toolbar: ONLY + | Single Unified Tool & Stage-Agent Picker | Send */}
                  <div className="tools">
                    {!agent.running && (
                      <>
                        <input
                          hidden
                          type="file"
                          ref={attached}
                          multiple
                          onChange={(e) => {
                            const files = Array.from(e.target.files ?? []);
                            e.target.value = '';
                            void perform(() => importInputs(files));
                          }}
                        />
                        <button
                          type="button"
                          className="composerIconBtn"
                          title="添加附件"
                          disabled={busy}
                          onClick={() => attached.current?.click()}
                        >
                          <Plus />
                        </button>
                      </>
                    )}

                    <HarnessToolPicker
                      catalog={catalog}
                      teamSelection={assistantSelection}
                      devSelection={modelSelection}
                      repository={Boolean(dir)}
                      busy={busy || !!agent.running}
                      quick={quick}
                      canReview={!!inputText && !busy && !loading}
                      onSelectTeam={updateTeamSelection}
                      onSelectDev={updateModelSelection}
                      onRefresh={refreshModelsAndClis}
                      onOpenSettings={controls.onOpenSettings}
                      onOpenRoles={controls.onOpenRoles}
                      onCustomGrant={() => void perform(reviewSend)}
                    />

                    <div className="grow" />

                    {agent.running && !draft.trim() ? (
                      <button
                        className="send isStop"
                        title="暂停"
                        onClick={() => void perform(() => agent.control('pause'))}
                      >
                        <Square />
                      </button>
                    ) : asking ? (
                      <button className="send isStop" title="停止" onClick={() => void desktop('cancel', thread)}>
                        <Square />
                      </button>
                    ) : (
                      <button
                        className="send"
                        title="发送 (Enter)"
                        aria-label={agent.running ? '追加要求' : '发送'}
                        disabled={!canSend}
                        onClick={() => void perform(send)}
                      >
                        <ArrowUp />
                      </button>
                    )}
                  </div>
                </div>

                {/* Minimal Orca-inspired footer under composer: workspace directory anchor */}
                <div className="under harnessUnder">
                  <button type="button" title={dir || '关联本地目录'} disabled={busy || !!agent.running || ctx.isRunActive} onClick={pick}>
                    <FolderOpen />
                    <span>{dir?.split(/[\\/]/).at(-1) || '打开目录'}</span>
                    {!dir && <ChevronDown />}
                  </button>
                  {dir && !agent.running && (
                    <button
                      type="button"
                      title="解除目录关联"
                      disabled={busy || ctx.isRunActive}
                      onClick={() => void perform(async () => save(await desktop<Preferences>('detach', thread)))}
                    >
                      <X />
                    </button>
                  )}
                  <button type="button" title="最近使用的目录" disabled={busy || !!agent.running || ctx.isRunActive}
                    onClick={()=>setHistoryTarget('folders')}><History/><span>最近目录</span></button>
                  <div className="grow" />
                  {isAnythingLive && (
                    <button type="button" className="underLivePill" onClick={() => showPane('flow')}>
                      <i className="dot" />
                      实时编排进度
                    </button>
                  )}
                </div>

                {!project && !dir && !loading && (
                  <Ideas
                    onPick={(text) => {
                      setDraft(text);
                      setSourceName('');
                      input.current?.focus();
                    }}
                  />
                )}
              </div>
            </main>

            {right && (
              <>
                {!wide && <PanelDivider width={panelWidth} onChange={setPanelWidth} />}
                <section
                  className="inspector"
                  style={
                    panelWidth && !wide
                      ? { width: 'clamp(340px, ' + panelWidth + 'px, 100% - 412px)' }
                      : undefined
                  }
                >
                  <nav className="inspectorNav">
                    <div className="inspectorTabs" role="tablist" aria-label="右侧工作栏">
                      {primaryTabs.map(([id, label, Icon]) => {
                        const count =
                          id === 'files'
                            ? new Set(agent.turns.flatMap((t) => t.files.map((f) => f.path))).size
                            : id === 'diff'
                              ? diffCount
                              : 0;
                        const liveFlow = id === 'flow' && isAnythingLive;
                        return (
                          <button
                            key={id}
                            type="button"
                            title={id === 'diff' ? '查看代码与版本改动 (Git Diff)' : label}
                            aria-label={label}
                            className={pane === id ? 'tab selected' : 'tab'}
                            onClick={() => showPane(id)}
                          >
                            <Icon />
                            <span>{label}</span>
                            {liveFlow && <i className="dot" aria-hidden="true" />}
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
                          type="button"
                          title={label}
                          aria-label={label}
                          className={pane === id ? 'tab utilTab selected' : 'tab utilTab'}
                          onClick={() => showPane(id)}
                        >
                          <Icon />
                        </button>
                      ))}
                      <span className="navSep" aria-hidden="true" />
                      <button
                        type="button"
                        title={wide ? '恢复分栏' : '展开面板'}
                        onClick={() => setWide((v) => !v)}
                      >
                        {wide ? <Minimize2 /> : <Maximize2 />}
                      </button>
                      <button type="button" title="关闭面板" onClick={closePane}>
                        <X />
                      </button>
                    </div>
                  </nav>
                  <Engineer
                    key={[pid, run?.id, dir, pane].join(':')}
                    dir={dir}
                    pick={pick}
                    studio={switchToStudio}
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
                      updateTeamSelection(sel);
                      closePane();
                      input.current?.focus();
                    }}
                    onComposeFeedback={(text) => {
                      setDraft((prev) => (prev.trim() ? `${prev.trim()}\n\n${text}` : text));
                      input.current?.focus();
                    }}
                    onNavigateInbox={handleNavigateInbox}
                    onCatalogRefresh={() => void loadModels()}
                  />
                </section>
              </>
            )}
          </div>
        )}
      </div>

      {agent.request && (
        <Grant
          request={agent.request}
          folder={dir}
          runId={run?.id}
          controls={teamControls}
          pick={pick}
          cancel={() => {
            if (!agent.request?.existing) {
              setDraft(agent.request?.text ?? '');
              setUploads(agent.request?.uploads ?? []);
            }
            agent.setGrant(undefined);
          }}
          started={(t) => {
            agent.merge(t);
            agent.setGrant(undefined);
            if (!agent.request?.existing) {
              setDraft('');
              setSourceName('');
              setUploads([]);
            }
            following.current = true;
          }}
        />
      )}

      {materials && (
        <Materials
          key={dir || prefs.materialsDir}
          folder={dir || prefs.materialsDir}
          projectId={pid}
          useProject={!!dir}
          initialRun={publication}
          pick={async () => {
            setPublication(undefined);
            save(await desktop<Preferences>('pick', thread));
          }}
          controls={controls}
          close={() => {
            setMaterials(false);
            setPublication(undefined);
            void agent.refresh();
          }}
          toggleTheme={toggleTheme}
          dark={theme === 'dark'}
        />
      )}

      {historyTarget && <SessionHistory target={historyTarget} deleted={deletedItems} prefs={prefs} projectId={pid}
        close={()=>setHistoryTarget(undefined)}
        changed={(next,op,id)=>{
          save(next);
          if(op==='trashSession' && id===pid) newSession();
          if(op==='useRecent' || op==='pick') showPane('files');
        }}/>}
      {palette && (
        <CommandPalette
          commands={commands}
          projects={historyItems}
          onProject={(id) => {
            setSurface('chat');
            void perform(() => switchProject(id));
          }}
          dismiss={() => setPalette(false)}
        />
      )}

      {request && (
        <Control
          req={request}
          controls={request.proposalId ? { ...controls, selection: proposalSelection } : controls}
          dir={dir}
          template={request.template ?? template}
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
            <h3>退出 HANSER？</h3>
            <p>退出将关闭本机控制器和运行中的 CLI 会话。</p>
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
    <RunProvider onBootstrapError={setError} excludedOnStartup={prefs.trashed}>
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
} else {
  root.render(
    <p>
      请使用 Taskflow Desktop 打开此页面。<a href="/">浏览器工作台</a>
    </p>,
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  ChevronLeft,
  FileCode2,
  FolderOpen,
  GitBranch,
  GitCompare,
  ListChecks,
  RotateCw,
} from 'lucide-react';
import { createTwoFilesPatch } from 'diff';
import { CliPanel } from './CliPanel';
import { useRunContext } from '../studio/RunContext';
import { studioApi, formatDuration } from '../studio/api';
import type { ArchiveManifest, NodeTrace, WorkbenchInboxItem } from '../studio/types';
import { AgentMatrixView } from '../studio/AgentMatrixView';
import { UnifiedInboxPanel } from '../studio/UnifiedInboxPanel';
import { desktop, labels, reason, stages, stageLabel, stageState, type ModelSelection } from './bridge';
import { PatchViewer } from './PatchViewer';
import {
  LiveProgressBanner,
  StageCards,
  TaskGraph,
  pickLatestActiveTurn,
  resolvePreferredSource,
  type LiveGraphSource,
} from './TaskGraph';
import { FileWorkbench } from './FileWorkbench';
import { ResidentBotsPanel } from './ResidentBotsPanel';
import type { AgentTurn } from './assistant/session';

export type Pane = 'flow' | 'files' | 'diff' | 'bots' | 'inbox' | 'terminal' | 'cli';

type Tools = {
  dir?: string;
  pick: () => void;
  studio: () => void;
  pane: Pane;
  template: string;
  focus: string;
  setFocus: (id: string) => void;
  turns?: AgentTurn[];
  openFilePath?: string;
  onClearOpenFile?: () => void;
  onShowPane?: (pane: Pane, stage?: string) => void;
  onInspectFile?: (path: string) => void;
  onUseForChat?: (selection: ModelSelection) => void;
  onCatalogRefresh?: () => void;
  onComposeFeedback?: (formattedPrompt: string) => void;
  onNavigateInbox?: (item: WorkbenchInboxItem) => void;
};

function useRead<T>(key: string, fn: () => Promise<T>) {
  const [data, setData] = useState<{ key: string; value?: T; error?: string }>();
  useEffect(() => {
    let live = true;
    fn().then(
      (value) => {
        if (live) setData({ key, value });
      },
      (e) => {
        if (live) setData({ key, error: reason(e) });
      },
    );
    return () => {
      live = false;
    };
  }, [key]);
  return data?.key === key ? data : { key };
}

function Flow({ dir, focus, setFocus, template, studio, turns = [], onInspectFile }: Tools) {
  const {
    currentRun: run,
    automatic,
    project,
    sseEvents,
    sseConnected,
    activeRunStatus,
    isRunActive,
    awaiting,
    refreshCurrentRun,
  } = useRunContext();
  const [viewMode, setViewMode] = useState<'graph' | 'matrix' | 'list'>('graph');
  const [manualSource, setManualSource] = useState<LiveGraphSource | null>(null);
  const latestTurn = useMemo(() => pickLatestActiveTurn(turns), [turns]);
  const preferredSource = useMemo(
    () => resolvePreferredSource({ run, isRunActive, awaiting, latestTurn }),
    [run, isRunActive, awaiting, latestTurn],
  );
  // Reset manual override whenever a brand new run or turn starts executing so live auto-follow kicks in.
  useEffect(() => {
    setManualSource(null);
  }, [run?.id, latestTurn?.id, isRunActive, latestTurn?.status === 'running']);
  const effectiveSource = manualSource ?? preferredSource;

  const graph = run?.workflowGraph?.nodes;
  const repository = run ? run.executionMode === 'brownfield' : Boolean(dir);
  const short = !repository && (run?.workflowTemplate ?? automatic?.workflowTemplate ?? template) === 'fast';
  const names: Record<string, string> = { coding: '独立工作树开发', api_test: '仓库测试', release: '候选分支与改动' };
  const list: readonly (readonly [string, string])[] = graph?.length
    ? graph.filter((n) => n.enabled).map((n) => [n.id, n.title] as const)
    : repository
      ? stages.filter(([id]) => id !== 'e2e_test').map(([id, title]) => [id, names[id] ?? title] as const)
      : stages.filter(([id]) => !short || !['meeting', 'planning', 'design_review'].includes(id)).map(([id, title]) => [id, title] as const);
  const traces = automatic?.nodeTraces ?? run?.nodeTraces;
  const active = run?.pendingHumanNodeId ?? automatic?.phase ?? run?.currentNodeId ?? '';
  const status = (id: string) =>
    stageState(
      id,
      active,
      activeRunStatus,
      traces?.[id]?.status ?? run?.stages?.find((s) => s.id === id)?.status,
    );
  const detail = useRead<NodeTrace | undefined>([run?.id, focus, run?.updatedAt].join(':'), async () =>
    run && focus && traces?.[focus]
      ? studioApi.getNodeTrace(run.projectId, run.id, focus, run.updatedAt)
      : undefined,
  );
  const node = detail.value ?? traces?.[focus];
  const taskState = (id: string) => {
    const state = automatic?.taskStatuses?.[id]?.status ?? run?.taskStatuses?.[id]?.status;
    if (state) return labels[state] ?? state;
    return repository && status('coding') === 'passed' ? '编码通过' : '未单列状态';
  };

  if (focus) {
    return (
      <div className="scroll padded">
        <button type="button" className="minor" onClick={() => setFocus('')}>
          <ChevronLeft />
          返回编排
        </button>
        <h3>{list.find(([id]) => id === focus)?.[1] || node?.title || stageLabel(focus)}</h3>
        <p>
          {labels[status(focus)] ?? status(focus)} {node?.durationMs ? formatDuration(node.durationMs) : ''}
        </p>
        {node?.summary && <p>{node.summary}</p>}
        {focus === 'intake' && <pre>{project?.source?.content}</pre>}
        {node?.testSuite && (
          <p>
            通过 {node.testSuite.passed} 项，失败 {node.testSuite.failed} 项
          </p>
        )}
        {focus === 'coding' &&
          run?.tasks?.map((task) => (
            <details key={task.id}>
              <summary>
                {task.title} · {taskState(task.id)}
              </summary>
              <p>{task.description}</p>
              <pre>{task.writePaths?.join('\n')}</pre>
            </details>
          ))}
        {detail.error && <p className="alert">{detail.error}</p>}
        {(node?.logs ?? []).map((l, i) => (
          <p className="log" key={i}>
            {l.message}
          </p>
        ))}
        {sseEvents
          .filter((e) => e.nodeId === focus && e.message && !node?.logs?.some((l) => l.message === e.message))
          .slice(-6)
          .map((e) => (
            <p key={e.seq} className="log">
              {e.message}
            </p>
          ))}
        <button type="button" className="minor" onClick={studio}>
          切换到工作台视图
          <ArrowUpRight />
        </button>
      </div>
    );
  }

  return (
    <div className={`flowPane${viewMode === 'graph' ? ' isGraphMode' : ' isListMode'}`}>
      <div className="subhead flowHead isGraphBar">
        <div className="flowSegment" role="tablist" aria-label="流程视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'graph'}
            className={viewMode === 'graph' ? 'isActive' : ''}
            onClick={() => setViewMode('graph')}
          >
            <GitBranch />
            编排图
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'matrix'}
            className={viewMode === 'matrix' ? 'isActive' : ''}
            onClick={() => setViewMode('matrix')}
          >
            <Activity />
            监控矩阵
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'list'}
            className={viewMode === 'list' ? 'isActive' : ''}
            onClick={() => setViewMode('list')}
          >
            <ListChecks />
            进度
          </button>
        </div>
        <div className="grow" />
        {run && (
          <button
            type="button"
            className="flowIconBtn"
            title="立即同步最新进度"
            onClick={() => void refreshCurrentRun()}
          >
            <RotateCw />
          </button>
        )}
        <button type="button" className="minor flowStudioBtn" onClick={studio}>
          工作台
          <ArrowUpRight />
        </button>
      </div>

      <LiveProgressBanner
        source={effectiveSource}
        run={run}
        automatic={automatic}
        activeRunStatus={activeRunStatus}
        isRunActive={isRunActive}
        sseConnected={sseConnected}
        sseEvents={sseEvents}
        latestTurn={latestTurn}
      />

      {viewMode === 'graph' ? (
        <TaskGraph
          run={run}
          automatic={automatic}
          turns={turns}
          sseEvents={sseEvents}
          sourceOverride={effectiveSource}
          onSourceChange={setManualSource}
          repository={repository}
          short={short}
          onSelectStage={(stageId) => {
            if (run || (stageId === 'intake' && project)) setFocus(stageId);
          }}
          onOpenFile={onInspectFile}
        />
      ) : viewMode === 'matrix' ? (
        <AgentMatrixView
          run={run}
          automatic={automatic}
          sseEvents={sseEvents}
          turns={turns}
          compact
          onSelectStage={(stageId) => setFocus(stageId)}
          onInspectFile={onInspectFile}
        />
      ) : (
        <div className="scroll padded flowListScroll">
          <StageCards
            list={list}
            statusOf={status}
            traces={traces ?? undefined}
            run={run}
            automatic={automatic}
            turns={turns}
            sseEvents={sseEvents}
            source={effectiveSource}
            hasProject={Boolean(project)}
            onSelectStage={(id) => setFocus(id)}
            onOpenFile={onInspectFile}
          />
        </div>
      )}
    </div>
  );
}

function CodePatch({ text }: { text: string }) {
  return (
    <pre className="source">
      {text.split('\n').map((line, i) => (
        <span
          key={i}
          className={
            line.startsWith('+')
              ? 'add'
              : line.startsWith('-')
                ? 'del'
                : line.startsWith('@@')
                  ? 'hunk'
                  : ''
          }
        >
          <em></em>
          {line || ' '}
        </span>
      ))}
    </pre>
  );
}

function ArchiveDiff({ projectId, runId, base }: { projectId: string; runId: string; base: string }) {
  const [name, setName] = useState('');
  const files = useRead(runId + base, async () => {
    const list = await Promise.all(
      [base, runId].map(async (id) => (await studioApi.getManifest(projectId, id)).manifest),
    );
    const index = (m: ArchiveManifest) => new Map(m.files.map((f) => [f.path, f.sha256]));
    const [a, b] = list.map(index);
    return [...new Set([...a.keys(), ...b.keys()])]
      .filter((path) => a.get(path) !== b.get(path))
      .map((path) => ({ path, old: a.has(path), current: b.has(path) }));
  });
  const diff = useRead(name, async () => {
    const selected = files.value?.find((f) => f.path === name);
    if (!selected) return '';
    const read = async (id: string) => (await studioApi.readArchiveFile(projectId, id, name)).content;
    return (
      createTwoFilesPatch(
        '旧版/' + name,
        '当前/' + name,
        selected.old ? await read(base) : '',
        selected.current ? await read(runId) : '',
        undefined,
        undefined,
        { timeout: 1000 },
      ) ?? '改动过大，请在文件栏查看原文'
    );
  });
  return name ? (
    <>
      <div className="fwBar">
        <button type="button" onClick={() => setName('')}>
          <ChevronLeft />
        </button>
        <span className="fwBarPath">{name}</span>
      </div>
      <CodePatch text={diff.error ?? diff.value ?? '读取中…'} />
    </>
  ) : (
    <div className="scroll padded">
      {files.error ??
        files.value?.map((f) => (
          <button key={f.path} type="button" className="row" onClick={() => setName(f.path)}>
            <span className={`diffTag ${f.old ? (f.current ? 'mod' : 'del') : 'add'}`}>
              {f.old ? (f.current ? '修改' : '删除') : '新增'}
            </span>
            <span>{f.path}</span>
          </button>
        )) ??
        '正在对比…'}
      {files.value?.length === 0 && <p className="emptyNote">两个版本文件完全一致</p>}
    </div>
  );
}

type GitChangesResult = {
  state: 'ok' | 'not-repo' | 'no-git' | 'error';
  message?: string;
  branch?: string;
  statusLines?: string[];
  untracked?: string[];
  patch?: string;
};

function Changes({ dir, pick, turns = [], onInspectFile, onComposeFeedback }: Tools) {
  const { project, currentRun: run, automatic } = useRunContext();
  const [version, reload] = useState(0);
  const canCompare = Boolean(run?.brownfieldDiff || automatic?.parentRunId);
  const [local, setLocal] = useState(!canCompare);
  const git = useRead<GitChangesResult | null>(dir + ':' + version + ':' + local, async () =>
    local && dir ? desktop<GitChangesResult>('gitChanges', { projectId: project?.id }) : null,
  );
  const producedFiles = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of turns) {
      for (const f of t.files) map.set(f.path, f.check?.summary || '');
    }
    return [...map.entries()].reverse();
  }, [turns]);

  return (
    <>
      <div className="filehead">
        <GitCompare className="fwBarIcon" />
        <select value={local ? 'local' : 'snapshot'} onChange={(e) => setLocal(e.target.value === 'local')}>
          <option value="local">本地 Git 未提交改动</option>
          {canCompare && <option value="snapshot">本轮运行代码改动</option>}
        </select>
        {local && git.value?.state === 'ok' && git.value.branch && (
          <span className="gitBranchPill mono">{git.value.branch.split('...')[0]}</span>
        )}
        <div className="grow" />
        <button type="button" title="刷新改动" onClick={() => reload((v) => v + 1)}>
          <RotateCw />
        </button>
      </div>
      {local ? (
        dir ? (
          git.error ? (
            <div className="emptyCard inset">
              <p>{git.error}</p>
            </div>
          ) : !git.value ? (
            <div className="fwLoading">正在检查 Git 改动…</div>
          ) : git.value.state === 'not-repo' ? (
            <div className="scroll padded">
              <div className="emptyCard">
                <p>当前目录未初始化 Git 仓库，暂无本地 Git 改动记录。</p>
                <button type="button" className="minor" onClick={pick}>
                  <FolderOpen />
                  更换为 Git 仓库目录
                </button>
              </div>
              {producedFiles.length > 0 && (
                <section className="fileSection" style={{ marginTop: 14 }}>
                  <div className="subhead">
                    <strong>本轮对话产出文件</strong>
                    <small>{producedFiles.length}</small>
                  </div>
                  <div className="chatFileList">
                    {producedFiles.map(([p, summary]) => (
                      <button
                        key={p}
                        type="button"
                        className="row chatFileRow"
                        onClick={() => onInspectFile?.(p)}
                      >
                        <FileCode2 />
                        <span className="chatFileMeta">
                          <b>{p}</b>
                          {summary && <small>{summary}</small>}
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              )}
            </div>
          ) : git.value.state !== 'ok' ? (
            <div className="emptyCard inset">
              <p>{git.value.message || '无法读取 Git 状态'}</p>
            </div>
          ) : !git.value.patch && !(git.value.untracked?.length) ? (
            <div className="emptyCard inset">
              <p>工作区干净，暂无未提交的代码改动。</p>
            </div>
          ) : (
            <div className="gitChangesBody">
              {git.value.untracked && git.value.untracked.length > 0 && (
                <div className="gitUntrackedBox">
                  <div className="gitUntrackedHead">
                    <span>新增未跟踪文件</span>
                    <small className="mono">{git.value.untracked.length}</small>
                  </div>
                  <div className="gitUntrackedList">
                    {git.value.untracked.slice(0, 24).map((p) => (
                      <button key={p} type="button" className="tgFileChip" onClick={() => onInspectFile?.(p)}>
                        <span className="diffTag add">新增</span>
                        <span>{p}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {git.value.patch ? (
                <PatchViewer
                  text={git.value.patch}
                  onSendAnnotations={onComposeFeedback ? text => onComposeFeedback(text) : undefined}
                />
              ) : (
                <div className="emptyCard inset">
                  <p>已跟踪文件无内容变更，上方为新增未跟踪文件。</p>
                </div>
              )}
            </div>
          )
        ) : (
          <div className="emptyCard inset">
            <p>关联本地 Git 仓库后，可在此查看未提交的代码改动（Git Diff）。</p>
            <button type="button" className="minor" onClick={pick}>
              <FolderOpen />
              关联本地目录
            </button>
          </div>
        )
      ) : run?.brownfieldDiff ? (
        <PatchViewer
          key={run.id}
          text={run.brownfieldDiff.patch || '没有记录代码补丁'}
          onSendAnnotations={onComposeFeedback ? text => onComposeFeedback(text) : undefined}
        />
      ) : run && automatic?.parentRunId ? (
        <ArchiveDiff projectId={run.projectId} runId={run.id} base={automatic.parentRunId} />
      ) : null}
    </>
  );
}

function Terminal({ dir, pick }: Tools) {
  const { project } = useRunContext();
  const [logs, setLogs] = useState<string[]>([]);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const out = useRef<HTMLPreElement>(null);
  useEffect(() => {
    out.current?.scrollTo({ top: out.current.scrollHeight });
  }, [logs]);
  async function send() {
    const input = value.trim();
    if (busy || !input) return;
    setValue('');
    if (input === 'clear') {
      setLogs([]);
      return;
    }
    setBusy(true);
    setLogs((prev) => [...prev.slice(-38), '› ' + input]);
    try {
      const result = await desktop<string>('console', { projectId: project?.id, text: input });
      setLogs((prev) => [...prev, result || '无输出']);
    } catch (e) {
      setLogs((prev) => [...prev, reason(e)]);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="term">
      <strong>只读终端</strong>
      <p>{dir || '选择本地目录后可检查文件与 Git 状态'}</p>
      {!dir && (
        <button type="button" className="minor" onClick={pick}>
          <FolderOpen />
          选择目录
        </button>
      )}
      <pre ref={out}>
        pwd ls cat 文件 git status{'\n'}git log git diff git branch clear{'\n\n'}
        {logs.join('\n')}
      </pre>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        ›{' '}
        <input
          aria-label="终端命令"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="输入命令"
          disabled={busy}
        />
      </form>
    </div>
  );
}

export function Engineer(props: Tools) {
  if (props.pane === 'files') {
    return (
      <FileWorkbench
        dir={props.dir}
        pick={props.pick}
        turns={props.turns}
        openFilePath={props.openFilePath}
        onClearOpenFile={props.onClearOpenFile}
        onComposeFeedback={props.onComposeFeedback}
      />
    );
  }
  if (props.pane === 'bots') {
    return <ResidentBotsPanel repoRoot={props.dir} onComposeFeedback={props.onComposeFeedback} />;
  }
  if (props.pane === 'inbox') {
    return <UnifiedInboxPanel compact onNavigate={props.onNavigateInbox} />;
  }
  const View = { flow: Flow, diff: Changes, terminal: Terminal, cli: CliPanel }[props.pane];
  return <View {...props} />;
}

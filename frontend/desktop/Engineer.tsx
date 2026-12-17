import { useEffect, useMemo, useState, useRef } from 'react';
import {
  Check,
  ChevronRight,
  ChevronLeft,
  Circle,
  CircleAlert,
  CircleDashed,
  Clock3,
  Copy,
  Download,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  ListChecks,
  LoaderCircle,
  MonitorPlay,
  Play,
  RotateCw,
  Search,
  Sparkles,
  Square,
  ArrowUpRight,
} from 'lucide-react';
import { CliPanel } from './CliPanel';
import { createTwoFilesPatch } from 'diff';
import { useRunContext } from '../studio/RunContext';
import { studioApi, formatDuration } from '../studio/api';
import type { ArchiveManifest, NodeTrace } from '../studio/types';
import { desktop, labels, reason, stages, stageLabel, stageState, type ModelSelection } from './bridge';
import { PatchViewer } from './PatchViewer';
import { TaskGraph } from './TaskGraph';
import { agentCall, type AgentTurn, type FileItem } from './assistant/session';

export type Pane = 'flow' | 'files' | 'diff' | 'terminal' | 'cli' | 'preview';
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
};
type Entry = { name: string; folder: boolean };
type ArtifactPayload = { text?: string; truncated?: boolean; sheets?: { name: string; rows: string[][]; count: number }[] };

const fmtSize = (n: number) => (n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB');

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
  const { currentRun: run, automatic, project, sseEvents, activeRunStatus } = useRunContext();
  const [viewMode, setViewMode] = useState<'graph' | 'list'>('graph');
  const graph = run?.workflowGraph?.nodes;
  const repository = run ? run.executionMode === 'brownfield' : Boolean(dir);
  const short = !repository && (run?.workflowTemplate ?? automatic?.workflowTemplate ?? template) === 'fast';
  const names: Record<string, string> = { coding: '独立工作树开发', api_test: '仓库测试', release: '候选分支与差异' };
  const list = graph?.length
    ? graph.filter((n) => n.enabled).map((n) => [n.id, n.title])
    : repository
      ? stages.filter(([id]) => id !== 'e2e_test').map(([id, title]) => [id, names[id] ?? title])
      : stages.filter(([id]) => !short || !['meeting', 'planning', 'design_review'].includes(id));
  const traces = run?.nodeTraces ?? automatic?.nodeTraces;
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
    const state = run?.taskStatuses?.[id]?.status ?? automatic?.taskStatuses?.[id]?.status;
    if (state) return labels[state] ?? state;
    return repository && status('coding') === 'passed' ? '编码通过' : '未单列状态';
  };
  if (focus)
    return (
      <div className="scroll padded">
        <button className="minor" onClick={() => setFocus('')}>
          <ChevronLeft />
          {stageLabel(focus)} · 返回流程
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
        <button className="minor" onClick={studio}>
          在工作台查看详情
          <ArrowUpRight />
        </button>
      </div>
    );
  return (
    <div className="scroll padded flowPane">
      <div className="subhead flowHead">
        <div className="flowSegment" role="tablist" aria-label="流程视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'graph'}
            className={viewMode === 'graph' ? 'isActive' : ''}
            onClick={() => setViewMode('graph')}
          >
            <GitBranch />
            编排任务图
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'list'}
            className={viewMode === 'list' ? 'isActive' : ''}
            onClick={() => setViewMode('list')}
          >
            <ListChecks />
            阶段清单
          </button>
        </div>
        <small>
          {run
            ? list.filter(([id]) => status(id) === 'passed').length + ' / ' + list.length
            : repository
              ? '仓库流程'
              : short
                ? '快速流程'
                : '标准流程'}
        </small>
      </div>

      {viewMode === 'graph' ? (
        <>
          <TaskGraph
            run={run}
            automatic={automatic}
            turns={turns}
            repository={repository}
            short={short}
            onSelectStage={(stageId) => {
              if (run || (stageId === 'intake' && project)) setFocus(stageId);
            }}
            onOpenFile={onInspectFile}
          />
          <div className="flowFooterActions">
            <button className="minor" onClick={studio}>
              打开完整工作台 <ArrowUpRight />
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="rail">
            {list.map(([id, title]) => {
              const state = status(id);
              return (
                <button
                  key={id}
                  className={'step ' + state}
                  onClick={() => setFocus(id)}
                  disabled={!run && !(id === 'intake' && project)}
                >
                  <i>
                    {state === 'passed' ? (
                      <Check />
                    ) : state === 'failed' ? (
                      <CircleAlert />
                    ) : state === 'running' ? (
                      <LoaderCircle className="spin" />
                    ) : state.startsWith('awaiting_') ? (
                      <Clock3 />
                    ) : state === 'skipped' ? (
                      <CircleDashed />
                    ) : (
                      <Circle />
                    )}
                  </i>
                  <span>{title}</span>
                  {run && (
                    <small title={labels[state] ?? state}>
                      {state === 'passed' && traces?.[id]?.durationMs
                        ? formatDuration(traces[id].durationMs!)
                        : labels[state] ?? state}
                    </small>
                  )}
                </button>
              );
            })}
          </div>
          {run?.tasks?.length ? (
            <>
              <h4>开发任务</h4>
              {run.tasks.map((t) => (
                <button className="row" key={t.id} onClick={() => setFocus('coding')}>
                  <span>{t.title}</span>
                  <small>{taskState(t.id)}</small>
                </button>
              ))}
            </>
          ) : null}
          <button className="minor" onClick={studio}>
            打开完整工作台 <ArrowUpRight />
          </button>
        </>
      )}
    </div>
  );
}

function Code({ text, patch = false }: { text: string; patch?: boolean }) {
  if (text.length > 180000) return <pre className="source">{text}</pre>;
  return (
    <pre className="source">
      {text.split('\n').map((line, i) => (
        <span
          key={i}
          className={
            patch
              ? line.startsWith('+')
                ? 'add'
                : line.startsWith('-')
                  ? 'del'
                  : line.startsWith('@@')
                    ? 'hunk'
                    : ''
              : ''
          }
        >
          <em>{patch ? '' : i + 1}</em>
          {line || ' '}
        </span>
      ))}
    </pre>
  );
}

function SheetPreview({ sheets }: { sheets: { name: string; rows: string[][]; count: number }[] }) {
  const [selected, setSelected] = useState(0);
  const table = sheets[selected] ?? sheets[0];
  if (!table) return null;
  return (
    <div className="scroll paneSheet">
      {sheets.length > 1 && (
        <div className="paneSheetTabs">
          {sheets.map((s, i) => (
            <button
              key={s.name + i}
              type="button"
              className={selected === i ? 'isActive' : ''}
              onClick={() => setSelected(i)}
            >
              {s.name} ({s.count})
            </button>
          ))}
        </div>
      )}
      <div className="paneSheetScroll">
        <table>
          <thead>
            <tr>
              {table.rows[0]?.map((cell, i) => (
                <th key={i}>{cell}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.slice(1).map((row, i) => (
              <tr key={i}>
                {row.map((cell, j) => (
                  <td key={j}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Directory({
  projectId,
  dir,
  path = '',
  filter = '',
  open,
}: {
  projectId?: string;
  dir: string;
  path?: string;
  filter?: string;
  open: (name: string) => void;
}) {
  const [expanded, setExpanded] = useState<string[]>([]);
  const files = useRead(dir + path, () => desktop<Entry[]>('ls', { projectId, path }));
  const query = filter.trim().toLowerCase();
  const visible = useMemo(() => {
    if (!files.value) return undefined;
    if (!query || path) return files.value;
    return files.value.filter((f) => f.folder || f.name.toLowerCase().includes(query));
  }, [files.value, query, path]);

  return (
    <div className="tree">
      {files.error ??
        visible?.map((f) => {
          const name = path ? path + '/' + f.name : f.name;
          const active = expanded.includes(name);
          return (
            <div key={name}>
              <button
                className="row"
                onClick={() =>
                  f.folder
                    ? setExpanded(active ? expanded.filter((n) => n !== name) : [...expanded, name])
                    : open(name)
                }
              >
                {f.folder ? active ? <FolderOpen /> : <Folder /> : <FileText />}
                <span>{f.name}</span>
                {f.folder && <ChevronRight className={active ? 'treeCaret open' : 'treeCaret'} />}
              </button>
              {active && <Directory projectId={projectId} dir={dir} path={name} filter={filter} open={open} />}
            </div>
          );
        }) ??
        '正在读取…'}
      {visible?.length === 0 && <p className="emptyNote">{query ? '没有匹配的顶层文件' : '此目录没有可显示的文件'}</p>}
    </div>
  );
}

type OpenedFile = {
  path: string;
  type: 'disk' | 'zip' | 'artifact' | 'source' | 'chat';
  turnId?: string;
  fileId?: string;
  owner?: string;
};

function Files({ dir, pick, turns = [], openFilePath, onClearOpenFile }: Tools) {
  const { project, currentRun: run, automatic } = useRunContext();
  const [file, setFile] = useState<OpenedFile>();
  const [version, reload] = useState(0);
  const [filter, setFilter] = useState('');
  const [copied, setCopied] = useState(false);

  const chatFiles = useMemo(() => {
    const map = new Map<string, { item: FileItem; turnId: string; owner: string; finished: boolean }>();
    for (const t of turns) {
      for (const f of t.files) {
        map.set(f.path, { item: f, turnId: t.id, owner: t.owner, finished: t.status === 'completed' });
      }
    }
    return [...map.values()].reverse();
  }, [turns]);

  useEffect(() => {
    if (!openFilePath) return;
    const hitChat = chatFiles.find((c) => c.item.path === openFilePath || c.item.path === openFilePath.replace(/^@\//, ''));
    if (hitChat) {
      setFile({
        type: 'chat',
        path: hitChat.item.path,
        turnId: hitChat.turnId,
        fileId: hitChat.item.id,
        owner: hitChat.owner,
      });
    } else if (dir) {
      setFile({ type: 'disk', path: openFilePath.replace(/^@\//, '') });
    }
    onClearOpenFile?.();
  }, [openFilePath, chatFiles, dir, onClearOpenFile]);

  const manifest = useRead([run?.id, automatic?.manifestAvailable, version].join(), async () =>
    run && automatic?.manifestAvailable ? (await studioApi.getManifest(run.projectId, run.id)).manifest : null,
  );
  const data = useRead<string | ArtifactPayload>(
    [run?.id, file?.type, file?.path, file?.fileId, version].join(),
    async () => {
      if (!file) return '';
      if (file.type === 'chat' && file.owner && file.turnId && file.fileId) {
        return agentCall<ArtifactPayload>(file.owner, 'artifact', { id: file.turnId, fileId: file.fileId });
      }
      if (file.type === 'disk') return desktop<string>('read', { projectId: project?.id, path: file.path });
      if (file.type === 'source') return project?.source?.content ?? project?.source?.text ?? '';
      if (!run) return '';
      if (file.type === 'zip') return (await studioApi.readArchiveFile(run.projectId, run.id, file.path)).content;
      const entry = run.artifacts?.find((a) => a.name === file.path);
      return entry?.content ?? studioApi.getArtifactText(run.projectId, run.id, file.path, entry?.sha256);
    },
  );

  if (file) {
    const payload = typeof data.value === 'object' && data.value !== null ? data.value : undefined;
    const textContent = typeof data.value === 'string' ? data.value : payload?.text;
    const copyable = typeof textContent === 'string' && textContent.length > 0;
    return (
      <>
        <div className="filehead">
          <button onClick={() => setFile(undefined)} title="返回文件列表">
            <ChevronLeft />
          </button>
          <span title={file.path}>{file.path}</span>
          {copyable && (
            <button
              title={copied ? '已复制' : '复制内容'}
              onClick={() =>
                void navigator.clipboard.writeText(textContent!).then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1400);
                })
              }
            >
              {copied ? <Check /> : <Copy />}
            </button>
          )}
          {file.type === 'chat' && file.owner && file.turnId && file.fileId && (
            <button
              title="导出文件"
              onClick={() => void agentCall(file.owner!, 'export', { id: file.turnId, fileId: file.fileId })}
            >
              <Download />
            </button>
          )}
          <button title="刷新文件" onClick={() => reload((v) => v + 1)}>
            <RotateCw />
          </button>
        </div>
        {data.error ? (
          <p className="inset alert">{data.error}</p>
        ) : payload?.sheets ? (
          <SheetPreview sheets={payload.sheets} />
        ) : (
          <Code text={textContent ?? '读取中…'} />
        )}
        {payload?.truncated && <p className="paneFootnote">仅显示部分内容，点击导出保存完整文件。</p>}
      </>
    );
  }

  return (
    <div className="scroll padded">
      {chatFiles.length > 0 && (
        <section className="fileSection">
          <div className="subhead">
            <strong className="sectionTitleWithIcon">
              <Sparkles />
              对话产出文件
            </strong>
            <small>{chatFiles.length} 份</small>
          </div>
          <div className="chatFileList">
            {chatFiles.map(({ item, turnId, owner }) => (
              <button
                key={item.id}
                className="row chatFileRow"
                onClick={() => setFile({ type: 'chat', path: item.path, turnId, fileId: item.id, owner })}
              >
                <FileCode2 />
                <span className="chatFileMeta">
                  <b>{item.path}</b>
                  <small>
                    {fmtSize(item.size)} · {item.check.summary}
                    {item.version > 1 ? ` · v${item.version}` : ''}
                  </small>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      <section className="fileSection">
        <div className="subhead">
          <strong>本地目录</strong>
          <button title="刷新目录" onClick={() => reload((v) => v + 1)}>
            <RotateCw />
          </button>
        </div>
        {dir ? (
          <>
            <label className="fileFilter">
              <Search />
              <input
                type="search"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="筛选文件名…"
                aria-label="筛选文件"
              />
            </label>
            <Directory
              key={version}
              dir={dir}
              projectId={project?.id}
              filter={filter}
              open={(path) => setFile({ path, type: 'disk' })}
            />
          </>
        ) : (
          <div className="emptyCard">
            <p>关联一个本地文件夹后，可以在右侧直接浏览源码、查看改动，或让 HANSER 读取分析。</p>
            <button className="minor" onClick={pick}>
              <FolderOpen />
              选择本地目录
            </button>
          </div>
        )}
      </section>

      {project && (
        <section className="fileSection">
          <h4>项目文档</h4>
          <button
            className="row"
            onClick={() => setFile({ type: 'source', path: project.source?.filename ?? '需求原文' })}
          >
            <FileText />
            <span>需求原文</span>
          </button>
          {run?.artifacts?.map((a) => (
            <button key={a.name} className="row" onClick={() => setFile({ type: 'artifact', path: a.name })}>
              <FileText />
              <span>{a.name}</span>
            </button>
          ))}
        </section>
      )}

      {manifest.error && <p className="alert">{manifest.error}</p>}
      {manifest.value && (
        <section className="fileSection">
          <h4>交付包</h4>
          {manifest.value.files.map((f) => (
            <button key={f.path} className="row" onClick={() => setFile({ type: 'zip', path: f.path })}>
              <FileText />
              <span>{f.path}</span>
            </button>
          ))}
        </section>
      )}
    </div>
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
      ) ?? '差异过大，请查看源文件'
    );
  });
  return name ? (
    <>
      <button className="minor" onClick={() => setName('')}>
        <ChevronLeft />
        版本差异
      </button>
      <Code patch text={diff.error ?? diff.value ?? '读取中…'} />
    </>
  ) : (
    <div className="scroll padded">
      {files.error ??
        files.value?.map((f) => (
          <button key={f.path} className="row" onClick={() => setName(f.path)}>
            {f.old ? (f.current ? '修改' : '删除') : '新增'}
            <span>{f.path}</span>
          </button>
        )) ??
        '正在对比…'}
      {files.value?.length === 0 && '两个版本文件一致'}
    </div>
  );
}

function Changes({ dir, pick }: Tools) {
  const { project, currentRun: run, automatic } = useRunContext();
  const [version, reload] = useState(0);
  const [local, setLocal] = useState(!run?.brownfieldDiff && !automatic?.parentRunId);
  const data = useRead(dir + ':' + version + local, async () =>
    local && dir ? desktop<string>('console', { projectId: project?.id, text: 'git diff' }) : '',
  );
  const canCompare = Boolean(run?.brownfieldDiff || automatic?.parentRunId);
  return (
    <>
      <div className="filehead">
        <select value={local ? 'local' : 'snapshot'} onChange={(e) => setLocal(e.target.value === 'local')}>
          <option value="local">本地 · 与 HEAD 对比</option>
          {canCompare && <option value="snapshot">运行 · 与基线对比</option>}
        </select>
        <button title="刷新差异" onClick={() => reload((v) => v + 1)}>
          <RotateCw />
        </button>
      </div>
      {local ? (
        dir ? (
          <PatchViewer
            text={data.error ?? (data.value === undefined ? '正在读取…' : data.value || '已跟踪文件没有改动')}
          />
        ) : (
          <div className="emptyCard inset">
            <p>关联 Git 仓库后，可在这里实时对比未提交的代码变更。</p>
            <button className="minor" onClick={pick}>
              <FolderOpen />
              选择本地 Git 目录
            </button>
          </div>
        )
      ) : run?.brownfieldDiff ? (
        <PatchViewer key={run.id} text={run.brownfieldDiff.patch || '没有记录补丁'} />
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
      <p>{dir || '选择本地目录后即可检查项目'}</p>
      {!dir && (
        <button className="minor" onClick={pick}>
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

function Preview({ turns = [] }: Tools) {
  const { currentRun: run, automatic, refreshCurrentRun } = useRunContext();
  const [error, setError] = useState('');
  const [waiting, setWaiting] = useState(false);
  const preview = automatic?.preview;
  const [url, setUrl] = useState(preview?.url);
  const [reload, setReload] = useState(0);
  useEffect(() => setUrl(preview?.url), [preview?.url]);

  const chatPages = useMemo(
    () =>
      turns
        .filter((t) => t.status === 'completed' && t.pages.length > 0)
        .flatMap((t) => t.pages.map((p) => ({ turnId: t.id, owner: t.owner, path: p.path }))),
    [turns],
  );

  async function toggle() {
    if (!run) return;
    setError('');
    setWaiting(true);
    try {
      if (url) {
        await studioApi.stopPreview(run.projectId, run.id);
        setUrl(null);
      } else setUrl((await studioApi.startPreview(run.projectId, run.id)).preview.url);
      await refreshCurrentRun();
    } catch (e) {
      setError(reason(e));
    } finally {
      setWaiting(false);
    }
  }
  const allowed =
    url && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/|$)/.test(url) && new URL(url).origin !== location.origin;
  return (
    <>
      <div className="filehead">
        <button disabled={waiting || (!url && !automatic?.previewAvailable)} onClick={() => void toggle()}>
          {url ? <Square /> : <Play />}
          {url ? '停止预览' : '启动预览'}
        </button>
        {url && (
          <button title="重新加载" onClick={() => setReload((v) => v + 1)}>
            <RotateCw />
          </button>
        )}
      </div>
      {error && <p className="alert inset">{error}</p>}
      {allowed ? (
        <iframe
          key={reload}
          sandbox="allow-scripts allow-forms allow-same-origin"
          referrerPolicy="no-referrer"
          title="项目预览"
          src={url}
        />
      ) : (
        <div className="scroll padded">
          {chatPages.length > 0 && (
            <section className="fileSection">
              <div className="subhead">
                <strong>对话生成的交互页面</strong>
                <small>{chatPages.length} 页</small>
              </div>
              {chatPages.map((p) => (
                <button
                  key={`${p.turnId}:${p.path}`}
                  className="row"
                  onClick={() =>
                    void agentCall(p.owner, 'preview', { id: p.turnId, path: p.path }).catch((e) => setError(reason(e)))
                  }
                >
                  <MonitorPlay />
                  <span>{p.path}</span>
                  <ArrowUpRight />
                </button>
              ))}
            </section>
          )}
          <div className="emptyCard">
            <p>{url ? '预览地址不受支持' : '对话生成的交互页面或交付包复验通过后，可在这里启动本机预览。'}</p>
          </div>
        </div>
      )}
    </>
  );
}

export function Engineer(props: Tools) {
  const View = { flow: Flow, files: Files, diff: Changes, terminal: Terminal, cli: CliPanel, preview: Preview }[
    props.pane
  ];
  return <View {...props} />;
}

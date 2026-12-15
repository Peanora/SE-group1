import { useEffect, useState, useRef } from 'react';
import {
  Check,
  ChevronRight,
  ChevronLeft,
  Circle,
  CircleAlert,
  CircleDashed,
  Clock3,
  FileText,
  Folder,
  FolderOpen,
  LoaderCircle,
  Play,
  RotateCw,
  Square,
  X,
  ArrowUpRight,
} from 'lucide-react';
import { CliPanel } from './CliPanel';
import { createTwoFilesPatch } from 'diff';
import { useRunContext } from '../studio/RunContext';
import { studioApi, formatDuration } from '../studio/api';
import type { ArchiveManifest, NodeTrace } from '../studio/types';
import { desktop, labels, reason, stages, stageLabel, stageState, type ModelSelection } from './bridge';
import { PatchViewer } from './PatchViewer';

export type Pane = 'flow' | 'files' | 'diff' | 'terminal' | 'cli' | 'preview';
type Tools = {
  dir?: string;
  pick: () => void;
  studio: () => void;
  pane: Pane;
  template: string;
  focus: string;
  setFocus: (id: string) => void;
  onUseForChat?: (selection: ModelSelection) => void;
  onCatalogRefresh?: () => void;
};
type Entry = { name: string; folder: boolean };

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

function Flow({ dir, focus, setFocus, template, studio }: Tools) {
  const { currentRun: run, automatic, project, sseEvents, activeRunStatus } = useRunContext();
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
  const status = (id: string) => stageState(id, active, activeRunStatus,
    traces?.[id]?.status ?? run?.stages?.find((s) => s.id === id)?.status);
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
    <div className="scroll padded">
      <div className="subhead">
        <strong>{run ? '执行进度' : '流程预览'}</strong>
        <small>
          {run
            ? list.filter(([id]) => status(id) === 'passed').length + ' / ' + list.length
             : repository ? '仓库流程' : short
              ? '快速流程'
              : '标准流程'}
        </small>
      </div>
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
              {run && <small title={labels[state] ?? state}>
                {state === 'passed' && traces?.[id]?.durationMs ? formatDuration(traces[id].durationMs!) : labels[state] ?? state}
              </small>}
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

function Directory({
  projectId,
  dir,
  path = '',
  open,
}: {
  projectId?: string;
  dir: string;
  path?: string;
  open: (name: string) => void;
}) {
  const [expanded, setExpanded] = useState<string[]>([]);
  const files = useRead(dir + path, () => desktop<Entry[]>('ls', { projectId, path }));
  return (
    <div className="tree">
      {files.error ??
        files.value?.map((f) => {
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
                {f.folder && <ChevronRight />}
              </button>
              {active && <Directory projectId={projectId} dir={dir} path={name} open={open} />}
            </div>
          );
        }) ??
        '正在读取…'}
      {files.value?.length === 0 && <p>此目录没有可显示的文件</p>}
    </div>
  );
}

function Files({ dir, pick }: Tools) {
  const { project, currentRun: run, automatic } = useRunContext();
  const [file, setFile] = useState<{ path: string; type: 'disk' | 'zip' | 'artifact' | 'source' }>();
  const [version, reload] = useState(0);
  const manifest = useRead([run?.id, automatic?.manifestAvailable, version].join(), async () =>
    run && automatic?.manifestAvailable ? (await studioApi.getManifest(run.projectId, run.id)).manifest : null,
  );
  const data = useRead([run?.id, file?.type, file?.path, version].join(), async () => {
    if (!file) return '';
    if (file.type === 'disk') return desktop<string>('read', { projectId: project?.id, path: file.path });
    if (file.type === 'source') return project?.source?.content ?? project?.source?.text ?? '';
    if (!run) return '';
    if (file.type === 'zip') return (await studioApi.readArchiveFile(run.projectId, run.id, file.path)).content;
    const entry = run.artifacts?.find((a) => a.name === file.path);
    return entry?.content ?? studioApi.getArtifactText(run.projectId, run.id, file.path, entry?.sha256);
  });
  if (file)
    return (
      <>
        <div className="filehead">
          <button onClick={() => setFile(undefined)} title="返回文件列表">
            <ChevronLeft />
          </button>
          <span>{file.path}</span>
          <button title="刷新文件" onClick={() => reload((v) => v + 1)}>
            <RotateCw />
          </button>
        </div>
        <Code text={data.error ?? data.value ?? '读取中…'} />
      </>
    );
  return (
    <div className="scroll padded">
      <div className="subhead">
        <strong>本地目录</strong>
        <button title="刷新目录" onClick={() => reload((v) => v + 1)}>
          <RotateCw />
        </button>
      </div>
      {dir ? (
        <Directory
          key={version}
          dir={dir}
          projectId={project?.id}
          open={(path) => setFile({ path, type: 'disk' })}
        />
      ) : (
        <button className="minor" onClick={pick}>
          <FolderOpen />
          选择本地目录
        </button>
      )}
      {project && (
        <>
          <h4>项目文档</h4>
          <button
            className="row"
            onClick={() => setFile({ type: 'source', path: project.source?.filename ?? '需求原文' })}
          >
            <FileText />
            需求原文
          </button>
        </>
      )}
      {run?.artifacts?.map((a) => (
        <button key={a.name} className="row" onClick={() => setFile({ type: 'artifact', path: a.name })}>
          <FileText />
          <span>{a.name}</span>
        </button>
      ))}
      {manifest.error && <p>{manifest.error}</p>}
      {manifest.value && (
        <>
          <h4>交付包</h4>
          {manifest.value.files.map((f) => (
            <button key={f.path} className="row" onClick={() => setFile({ type: 'zip', path: f.path })}>
              <FileText />
              <span>{f.path}</span>
            </button>
          ))}
        </>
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
          <button className="minor inset" onClick={pick}>
            <FolderOpen />
            选择本地 Git 目录
          </button>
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

function Preview() {
  const { currentRun: run, automatic, refreshCurrentRun } = useRunContext();
  const [error, setError] = useState('');
  const [waiting, setWaiting] = useState(false);
  const preview = automatic?.preview;
  const [url, setUrl] = useState(preview?.url);
  const [reload, setReload] = useState(0);
  useEffect(() => setUrl(preview?.url), [preview?.url]);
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
      {error && <p className="alert">{error}</p>}
      {allowed ? (
        <iframe
          key={reload}
          sandbox="allow-scripts allow-forms allow-same-origin"
          referrerPolicy="no-referrer"
          title="项目预览"
          src={url}
        />
      ) : (
        <p className="inset">{url ? '预览地址不受支持' : '交付包通过复验后，可在这里启动本机预览。'}</p>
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

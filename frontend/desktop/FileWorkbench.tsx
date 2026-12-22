import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Crosshair,
  Download,
  Eye,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  MessageSquarePlus,
  Monitor,
  MonitorPlay,
  Music,
  Play,
  Quote,
  RotateCw,
  Search,
  Send,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Square,
  Trash2,
  WrapText,
  X,
} from 'lucide-react';
import { useRunContext } from '../studio/RunContext';
import { studioApi } from '../studio/api';
import type { MicroIterateScopeResponse } from '../studio/types';
import { desktop, reason } from './bridge';
import { MarkdownBody } from './MarkdownBody';
import { agentCall, type AgentTurn, type FileItem } from './assistant/session';
import './file-workbench-enhancements.css';

type Entry = { name: string; folder: boolean };
type Sheet = { name: string; rows: string[][]; count: number };

type DiskAssetPayload = {
  kind: 'image' | 'pdf' | 'audio' | 'video' | 'html' | 'markdown' | 'json' | 'table' | 'code' | 'binary';
  mime?: string;
  ext?: string;
  size?: number;
  dataUrl?: string;
  text?: string;
  truncated?: boolean;
  sheets?: Sheet[];
  note?: string;
};

type ChatArtifactPayload = {
  text?: string;
  url?: string;
  truncated?: boolean;
  sheets?: Sheet[];
};

export type OpenedFile = {
  path: string;
  type: 'disk' | 'zip' | 'artifact' | 'source' | 'chat' | 'live-url';
  turnId?: string;
  fileId?: string;
  owner?: string;
  url?: string;
};

const fmtSize = (n?: number) => {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
};

function extOf(p: string) {
  const idx = p.lastIndexOf('.');
  return idx >= 0 ? p.slice(idx).toLowerCase() : '';
}

function fileIcon(p: string) {
  const ext = extOf(p);
  if (ext === '.html' || ext === '.htm') return Globe;
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.bmp', '.avif'].includes(ext)) return ImageIcon;
  if (['.csv', '.tsv', '.xlsx', '.xls'].includes(ext)) return FileSpreadsheet;
  if (ext === '.json') return FileJson;
  if (['.mp4', '.webm', '.mov'].includes(ext)) return Film;
  if (['.mp3', '.wav', '.ogg', '.m4a'].includes(ext)) return Music;
  if (['.md', '.mdx', '.txt', '.pdf', '.docx'].includes(ext)) return FileText;
  return FileCode2;
}

function inferKindFromPath(p: string, raw: string | ChatArtifactPayload | DiskAssetPayload): DiskAssetPayload {
  if (typeof raw === 'object' && raw !== null && 'kind' in raw) {
    return raw as DiskAssetPayload;
  }
  const ext = extOf(p);
  if (typeof raw === 'object' && raw !== null) {
    const art = raw as ChatArtifactPayload;
    if (art.url?.startsWith('data:image/')) {
      return { kind: 'image', dataUrl: art.url, text: art.text };
    }
    if (art.url?.startsWith('data:application/pdf')) {
      return { kind: 'pdf', dataUrl: art.url };
    }
    if (art.sheets) {
      return { kind: 'table', sheets: art.sheets, text: art.text, truncated: art.truncated };
    }
    const text = art.text ?? '';
    if (ext === '.html' || ext === '.htm') return { kind: 'html', text, truncated: art.truncated };
    if (ext === '.md' || ext === '.mdx') return { kind: 'markdown', text, truncated: art.truncated };
    if (ext === '.json') return { kind: 'json', text, truncated: art.truncated };
    return { kind: 'code', ext, text, truncated: art.truncated };
  }
  const text = typeof raw === 'string' ? raw : '';
  if (ext === '.html' || ext === '.htm') return { kind: 'html', text };
  if (ext === '.md' || ext === '.mdx') return { kind: 'markdown', text };
  if (ext === '.json') return { kind: 'json', text };
  if (ext === '.svg' && text.trimStart().startsWith('<svg')) {
    return {
      kind: 'image',
      mime: 'image/svg+xml',
      dataUrl: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text),
      text,
    };
  }
  return { kind: 'code', ext, text };
}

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

export interface FileLineComment {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  snippet: string;
  comment: string;
}

function fileTabKey(f: OpenedFile): string {
  return `${f.type}:${f.path}:${f.fileId || f.url || ''}`;
}

function CodeBlock({
  text,
  wrap,
  filePath,
  comments,
  canComment,
  onAddComment,
  onDeleteComment,
}: {
  text: string;
  wrap: boolean;
  filePath: string;
  comments: FileLineComment[];
  canComment: boolean;
  onAddComment: (item: Omit<FileLineComment, 'id'>) => void;
  onDeleteComment: (id: string) => void;
}) {
  const [rangeStart, setRangeStart] = useState<number | null>(null);
  const [rangeEnd, setRangeEnd] = useState<number | null>(null);
  const [draft, setDraft] = useState('');

  if (text.length > 180000) {
    return <pre className={`source${wrap ? ' isWrap' : ''}`}>{text}</pre>;
  }
  const lines = text.split('\n');
  const fileComments = comments.filter(c => c.path === filePath);
  const minSel = rangeStart != null && rangeEnd != null ? Math.min(rangeStart, rangeEnd) : null;
  const maxSel = rangeStart != null && rangeEnd != null ? Math.max(rangeStart, rangeEnd) : null;

  const handleLineClick = (lineNum: number, shiftKey: boolean) => {
    if (!canComment) return;
    if (shiftKey && rangeStart != null) {
      setRangeEnd(lineNum);
    } else if (rangeStart === lineNum && rangeEnd === lineNum) {
      setRangeStart(null);
      setRangeEnd(null);
      setDraft('');
    } else {
      setRangeStart(lineNum);
      setRangeEnd(lineNum);
    }
  };

  const saveComment = () => {
    const trimmed = draft.trim();
    if (!trimmed || minSel == null || maxSel == null) return;
    const snippet = lines.slice(minSel - 1, Math.min(maxSel, minSel + 3)).join('\n').slice(0, 240);
    onAddComment({ path: filePath, startLine: minSel, endLine: maxSel, snippet, comment: trimmed });
    setRangeStart(null);
    setRangeEnd(null);
    setDraft('');
  };

  return (
    <div className={`source${wrap ? ' isWrap' : ''}`}>
      {lines.map((line, idx) => {
        const lineNum = idx + 1;
        const selected = minSel != null && maxSel != null && lineNum >= minSel && lineNum <= maxSel;
        const lineNotes = fileComments.filter(c => c.endLine === lineNum);
        const hasComment = fileComments.some(c => lineNum >= c.startLine && lineNum <= c.endLine);
        return (
          <div key={idx}>
            <div className={`fwCodeRow${selected ? ' isSelected' : ''}${hasComment ? ' hasComment' : ''}`}>
              <button
                type="button"
                className="fwLineBtn"
                title={canComment ? `点击评注第 ${lineNum} 行（按住 Shift 点击可选区间）` : `第 ${lineNum} 行`}
                onClick={e => handleLineClick(lineNum, e.shiftKey)}
              >
                {lineNum}
              </button>
              <code className="fwCodeText">{line || ' '}</code>
            </div>
            {lineNotes.map(note => (
              <div key={note.id} className="fwInlineCommentCard">
                <span>
                  <strong>
                    L{note.startLine}{note.endLine > note.startLine ? `–L${note.endLine}` : ''}
                  </strong>{' '}
                  {note.comment}
                </span>
                <button type="button" className="fwTabClose" title="删除评论" onClick={() => onDeleteComment(note.id)}>
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
            {maxSel === lineNum && minSel != null && (
              <div className="fwInlineCommentBox">
                <div>
                  <strong>
                    评注 {filePath} · L{minSel}{maxSel > minSel ? `–L${maxSel}` : ''}
                  </strong>
                  <small style={{ marginLeft: 8, opacity: 0.7 }}>提示：Shift+点击其他行号可扩展区间</small>
                </div>
                <textarea
                  rows={2}
                  autoFocus
                  value={draft}
                  onChange={e => setDraft(e.target.value)}
                  placeholder="输入针对这段代码的修改建议或疑问…"
                />
                <div className="fwInlineCommentActions">
                  <button type="button" className="minor" onClick={() => { setRangeStart(null); setRangeEnd(null); setDraft(''); }}>
                    取消
                  </button>
                  <button type="button" className="minor isPrimary" disabled={!draft.trim()} onClick={saveComment}>
                    <MessageSquarePlus size={12} /> 保存行评
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function SheetPreview({ sheets }: { sheets: Sheet[] }) {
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

type DesignSelectionPayload = {
  selector: string;
  tagName: string;
  text: string;
  outerHtml: string;
  styles: Record<string, string>;
  sanitizedUrl: string;
  viewport?: { width: number; height: number };
};

function makeInspectNonce(): string {
  const arr = new Uint8Array(16);
  crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
}

function HtmlPreviewFrame({
  file,
  projectId,
  html,
  title,
  reloadKey,
  designMode = false,
  onElementSelect,
}: {
  file: OpenedFile;
  projectId?: string;
  html: string;
  title: string;
  reloadKey: number;
  designMode?: boolean;
  onElementSelect?: (el: DesignSelectionPayload) => void;
}) {
  const [url, setUrl] = useState('');
  const [err, setErr] = useState('');
  const nonce = useMemo(() => makeInspectNonce(), [file.path, reloadKey]);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    let live = true;
    setErr('');
    setUrl('');
    const stagePromise =
      file.type === 'chat' && file.owner && file.turnId
        ? desktop<{ url: string }>('stageSite', { projectId: file.owner, turnId: file.turnId, path: file.path })
        : file.type === 'disk'
          ? desktop<{ url: string }>('stageDiskHtml', { projectId, path: file.path })
          : desktop<{ url: string }>('stageHtml', { html: html || '<!doctype html><html><body></body></html>' });
    void stagePromise.then(
      (res) => {
        if (live) setUrl(res.url);
      },
      (e) => {
        if (live) setErr(reason(e));
      },
    );
    return () => {
      live = false;
    };
  }, [file.type, file.owner, file.turnId, file.path, projectId, html, reloadKey]);

  const frameUrl = useMemo(() => {
    if (!url) return '';
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}__tf_inspect=${nonce}`;
  }, [url, nonce]);

  useEffect(() => {
    if (!frameUrl || !iframeRef.current?.contentWindow) return;
    try {
      const targetOrigin = new URL(frameUrl).origin;
      iframeRef.current.contentWindow.postMessage({ type: 'tf-inspect-toggle', nonce, enabled: designMode }, targetOrigin);
    } catch {
      /* ignore before frame ready */
    }
  }, [frameUrl, nonce, designMode]);

  useEffect(() => {
    if (!frameUrl || !onElementSelect) return;
    const expectedOrigin = new URL(frameUrl).origin;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (event.origin !== expectedOrigin) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || data.type !== 'tf-design-select' || data.nonce !== nonce) return;
      if (!data.element || typeof data.element !== 'object') return;
      onElementSelect({
        selector: String(data.element.selector || '').slice(0, 400),
        tagName: String(data.element.tagName || '').slice(0, 40),
        text: String(data.element.text || '').slice(0, 300),
        outerHtml: String(data.element.outerHtml || '').slice(0, 1400),
        styles: data.element.styles && typeof data.element.styles === 'object' ? data.element.styles : {},
        sanitizedUrl: String(data.element.sanitizedUrl || '').split('?')[0].slice(0, 300),
        viewport: data.element.viewport,
      });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [frameUrl, nonce, onElementSelect]);

  if (err) return <p className="inset alert">{err}</p>;
  if (!frameUrl) return <div className="fwLoading">正在渲染完整网页…</div>;
  return (
    <iframe
      ref={iframeRef}
      key={`${reloadKey}:${frameUrl}`}
      className="fwWebFrame"
      sandbox="allow-scripts allow-forms allow-modals allow-same-origin"
      referrerPolicy="no-referrer"
      title={title}
      src={frameUrl}
      onLoad={() => {
        if (!designMode || !iframeRef.current?.contentWindow) return;
        try {
          iframeRef.current.contentWindow.postMessage(
            { type: 'tf-inspect-toggle', nonce, enabled: true },
            new URL(frameUrl).origin,
          );
        } catch {
          /* ignore */
        }
      }}
    />
  );
}

function PdfPreview({ dataUrl, title }: { dataUrl: string; title: string }) {
  const [blobUrl, setBlobUrl] = useState('');
  useEffect(() => {
    const base64 = dataUrl.split(',')[1] ?? '';
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    setBlobUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [dataUrl]);

  if (!blobUrl) return <div className="fwLoading">正在加载 PDF…</div>;
  return <iframe className="fwPdfFrame" src={blobUrl} title={title} />;
}

function DirectoryTree({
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
  const files = useRead(dir + ':' + path, () => desktop<Entry[]>('ls', { projectId, path }));
  const query = filter.trim().toLowerCase();
  const visible = useMemo(() => {
    if (!files.value) return undefined;
    if (!query || path) return files.value;
    return files.value.filter((f) => f.folder || f.name.toLowerCase().includes(query));
  }, [files.value, query, path]);

  return (
    <div className="tree">
      {files.error ? (
        <p className="alert">{files.error}</p>
      ) : (
        visible?.map((f) => {
          const name = path ? path + '/' + f.name : f.name;
          const active = expanded.includes(name);
          const Icon = f.folder ? (active ? FolderOpen : Folder) : fileIcon(f.name);
          return (
            <div key={name}>
              <button
                type="button"
                className="row"
                onClick={() =>
                  f.folder
                    ? setExpanded(active ? expanded.filter((n) => n !== name) : [...expanded, name])
                    : open(name)
                }
              >
                <Icon />
                <span>{f.name}</span>
                {f.folder && <ChevronRight className={active ? 'treeCaret open' : 'treeCaret'} />}
              </button>
              {active && <DirectoryTree projectId={projectId} dir={dir} path={name} filter={filter} open={open} />}
            </div>
          );
        }) ?? <p className="emptyNote">正在读取…</p>
      )}
      {visible?.length === 0 && <p className="emptyNote">{query ? '没有匹配的文件' : '空目录'}</p>}
    </div>
  );
}

export function FileWorkbench({
  dir,
  pick,
  turns = [],
  openFilePath,
  onClearOpenFile,
  onComposeFeedback,
}: {
  dir?: string;
  pick: () => void;
  turns?: AgentTurn[];
  openFilePath?: string;
  onClearOpenFile?: () => void;
  onComposeFeedback?: (formattedPrompt: string) => void;
}) {
  const { project, currentRun: run, automatic, refreshCurrentRun } = useRunContext();
  const [openTabs, setOpenTabs] = useState<OpenedFile[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [lineComments, setLineComments] = useState<FileLineComment[]>([]);
  const [scopePreview, setScopePreview] = useState<MicroIterateScopeResponse | null>(null);
  const [scopeBusy, setScopeBusy] = useState(false);
  const [version, reload] = useState(0);

  const file = useMemo(
    () => (activeKey ? openTabs.find(t => fileTabKey(t) === activeKey) : undefined),
    [openTabs, activeKey],
  );

  const setFile = (next: OpenedFile | undefined) => {
    if (!next) {
      setActiveKey(null);
      return;
    }
    const key = fileTabKey(next);
    setOpenTabs(prev => (prev.some(t => fileTabKey(t) === key) ? prev : [...prev.slice(-11), next]));
    setActiveKey(key);
  };

  const closeTab = (key: string) => {
    setOpenTabs(prev => {
      const idx = prev.findIndex(t => fileTabKey(t) === key);
      const nextList = prev.filter(t => fileTabKey(t) !== key);
      if (activeKey === key) {
        const fallback = nextList[Math.max(0, idx - 1)] ?? nextList[0];
        setActiveKey(fallback ? fileTabKey(fallback) : null);
      }
      return nextList;
    });
  };
  const [filter, setFilter] = useState('');
  const [category, setCategory] = useState<'all' | 'outputs' | 'disk' | 'web' | 'docs'>('all');
  const [renderMode, setRenderMode] = useState<'preview' | 'source'>('preview');
  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [designMode, setDesignMode] = useState(false);
  const [selectedEl, setSelectedEl] = useState<DesignSelectionPayload | null>(null);
  const [designNote, setDesignNote] = useState('');
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [customUrl, setCustomUrl] = useState('');

  useEffect(() => {
    setSelectedEl(null);
    setDesignNote('');
  }, [file?.path, version]);

  const sendDesignSelection = () => {
    if (!selectedEl || !onComposeFeedback) return;
    const styleLines = Object.entries(selectedEl.styles)
      .filter(([, v]) => v && v !== 'none' && v !== 'normal' && v !== '0px')
      .slice(0, 8)
      .map(([k, v]) => `${k}: ${v}`)
      .join('; ');
    const parts = [
      `请针对预览页面 \`${file?.path || selectedEl.sanitizedUrl}\` 中的选中元素做局部界面微调：`,
      `- 选择器：\`${selectedEl.selector || selectedEl.tagName}\``,
      selectedEl.text ? `- 文本内容：${selectedEl.text}` : '',
      styleLines ? `- 当前样式：\`${styleLines}\`` : '',
      selectedEl.outerHtml ? `- HTML 片段：\`${selectedEl.outerHtml.slice(0, 500)}\`` : '',
      `- 修改要求：${designNote.trim() || '请优化此元素的布局、配色与视觉层次'}`,
    ].filter(Boolean);
    onComposeFeedback(parts.join('\n'));
    setDesignMode(false);
    setSelectedEl(null);
    setDesignNote('');
  };

  const handleDispatchLineComments = async (withScope: boolean) => {
    if (!lineComments.length || !onComposeFeedback) return;
    let scopeHeader = '';
    if (withScope && project && run) {
      setScopeBusy(true);
      setPreviewError('');
      try {
        const res = await studioApi.proposeMicroIterateScope(project.id, run.id, {
          candidatePaths: [...new Set(lineComments.map(c => c.path))],
          annotations: lineComments.map(c => ({
            path: c.path,
            line: c.startLine,
            endLine: c.endLine,
            comment: c.comment,
          })),
        });
        setScopePreview(res);
        scopeHeader = `[micro-iterate confirmedScopeId=${res.confirmedScopeId} allowedPaths=${res.allowedWritePaths.join(', ')}]\n`;
      } catch (e) {
        setPreviewError('微调作用域预检失败（已改用普通反馈格式）：' + reason(e));
      } finally {
        setScopeBusy(false);
      }
    }
    const lines = [
      `${scopeHeader}请针对以下 ${lineComments.length} 处源码行级评论进行定向微调：`,
      '',
      ...lineComments.flatMap((c, i) => [
        `${i + 1}. \`${c.path}\`:L${c.startLine}${c.endLine > c.startLine ? `-L${c.endLine}` : ''}`,
        c.snippet ? `   代码参考：\`${c.snippet.split('\n')[0].trim().slice(0, 140)}\`` : '',
        `   修改意见：${c.comment}`,
      ].filter(Boolean)),
    ];
    onComposeFeedback(lines.join('\n'));
    setLineComments([]);
  };

  const livePreviewUrl = automatic?.preview?.url ?? null;

  const chatFiles = useMemo(() => {
    const map = new Map<string, { item: FileItem; turnId: string; owner: string; finished: boolean }>();
    for (const t of turns) {
      for (const f of t.files) {
        map.set(f.path, { item: f, turnId: t.id, owner: t.owner, finished: t.status === 'completed' });
      }
    }
    return [...map.values()].reverse();
  }, [turns]);

  const chatWebPages = useMemo(
    () => chatFiles.filter((c) => /\.(?:html|htm)$/i.test(c.item.path)),
    [chatFiles],
  );

  useEffect(() => {
    if (!openFilePath) return;
    const cleanPath = openFilePath.replace(/^@\//, '');
    const hitChat = chatFiles.find((c) => c.item.path === openFilePath || c.item.path === cleanPath);
    if (hitChat) {
      setFile({
        type: 'chat',
        path: hitChat.item.path,
        turnId: hitChat.turnId,
        fileId: hitChat.item.id,
        owner: hitChat.owner,
      });
      setRenderMode('preview');
    } else if (dir) {
      setFile({ type: 'disk', path: cleanPath });
      setRenderMode('preview');
    }
    onClearOpenFile?.();
  }, [openFilePath, chatFiles, dir, onClearOpenFile]);

  const manifest = useRead([run?.id, automatic?.manifestAvailable, version].join(':'), async () =>
    run && automatic?.manifestAvailable ? (await studioApi.getManifest(run.projectId, run.id)).manifest : null,
  );

  const rawAsset = useRead<DiskAssetPayload | ChatArtifactPayload | string>(
    [run?.id, file?.type, file?.path, file?.fileId, file?.url, version].join(':'),
    async () => {
      if (!file || file.type === 'live-url') return '';
      if (file.type === 'chat' && file.owner && file.turnId && file.fileId) {
        return agentCall<ChatArtifactPayload>(file.owner, 'artifact', { id: file.turnId, fileId: file.fileId });
      }
      if (file.type === 'disk') {
        return desktop<DiskAssetPayload>('readAsset', { projectId: project?.id, path: file.path });
      }
      if (file.type === 'source') {
        return project?.source?.content ?? project?.source?.text ?? '';
      }
      if (!run) return '';
      if (file.type === 'zip') {
        return (await studioApi.readArchiveFile(run.projectId, run.id, file.path)).content;
      }
      const entry = run.artifacts?.find((a) => a.name === file.path);
      return entry?.content ?? studioApi.getArtifactText(run.projectId, run.id, file.path, entry?.sha256);
    },
  );

  const toggleLivePreview = async () => {
    if (!run || previewBusy) return;
    setPreviewError('');
    setPreviewBusy(true);
    try {
      if (livePreviewUrl) {
        await studioApi.stopPreview(run.projectId, run.id);
        if (file?.type === 'live-url' && file.url === livePreviewUrl) setFile(undefined);
      } else {
        const res = await studioApi.startPreview(run.projectId, run.id);
        if (res.preview.url) {
          setFile({ type: 'live-url', path: res.preview.url, url: res.preview.url });
        }
      }
      await refreshCurrentRun();
    } catch (e) {
      setPreviewError(reason(e));
    } finally {
      setPreviewBusy(false);
    }
  };

  const openLocalhostUrl = () => {
    const raw = customUrl.trim();
    if (!raw) return;
    const normalized = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    if (!/^http:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/|$)/.test(normalized)) {
      setPreviewError('仅支持预览本机地址（http://localhost:端口 或 http://127.0.0.1:端口）');
      return;
    }
    if (new URL(normalized).origin === location.origin) {
      setPreviewError('不能嵌套预览工作台自身地址');
      return;
    }
    setPreviewError('');
    setFile({ type: 'live-url', path: normalized, url: normalized });
  };

  // --- Opened File / Webpage View ---
  if (file) {
    if (file.type === 'live-url' && file.url) {
      const safe =
        /^http:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/|$)/.test(file.url) &&
        new URL(file.url).origin !== location.origin;
      return (
        <div className="fwViewer">
          <div className="fwBar">
            <button type="button" onClick={() => setFile(undefined)} title="返回列表">
              <ChevronLeft />
            </button>
            <Globe className="fwBarIcon" />
            <span className="fwBarPath mono" title={file.url}>{file.url}</span>
            <div className="fwSeg">
              <button
                type="button"
                className={viewport === 'desktop' ? 'isActive' : ''}
                title="自适应桌面视图"
                onClick={() => setViewport('desktop')}
              >
                <Monitor />
              </button>
              <button
                type="button"
                className={viewport === 'mobile' ? 'isActive' : ''}
                title="手机视图 (390px)"
                onClick={() => setViewport('mobile')}
              >
                <Smartphone />
              </button>
            </div>
            <button type="button" title="刷新网页" onClick={() => reload((v) => v + 1)}>
              <RotateCw />
            </button>
            {livePreviewUrl === file.url && (
              <button type="button" title="停止服务" disabled={previewBusy} onClick={() => void toggleLivePreview()}>
                <Square />
              </button>
            )}
          </div>
          {safe ? (
            <div className={`fwWebStage${viewport === 'mobile' ? ' isMobile' : ''}`}>
              <iframe
                key={version}
                className="fwWebFrame"
                sandbox="allow-scripts allow-forms allow-same-origin"
                referrerPolicy="no-referrer"
                title={file.path}
                src={file.url}
              />
            </div>
          ) : (
            <p className="inset alert">预览地址不受支持</p>
          )}
        </div>
      );
    }

    const isHtmlFile = /\.(?:html|htm)$/i.test(file.path);
    const asset = rawAsset.value !== undefined ? inferKindFromPath(file.path, rawAsset.value) : null;
    const isPreviewable =
      isHtmlFile ||
      (asset &&
        (asset.kind === 'html' ||
          asset.kind === 'markdown' ||
          asset.kind === 'table' ||
          (asset.kind === 'image' && Boolean(asset.text))));
    const formattedText =
      asset?.kind === 'json' && asset.text
        ? (() => {
            try {
              return JSON.stringify(JSON.parse(asset.text), null, 2);
            } catch {
              return asset.text;
            }
          })()
        : asset?.text;
    const copyable = Boolean(formattedText);
    const Icon = fileIcon(file.path);

    return (
      <div className="fwViewer">
        {openTabs.length > 0 && (
          <div className="fwTabBar" role="tablist" aria-label="已打开文件标签">
            {openTabs.map(t => {
              const key = fileTabKey(t);
              const isAct = key === activeKey;
              const shortName = t.path.split(/[\\/]/).at(-1) || t.path;
              return (
                <div key={key} className={`fwTabItem${isAct ? ' isActive' : ''}`}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isAct}
                    className="fwTabLabel"
                    style={{ border: 0, background: 'transparent', color: 'inherit', padding: 0, cursor: 'pointer' }}
                    title={t.path}
                    onClick={() => setActiveKey(key)}
                  >
                    {shortName}
                  </button>
                  <button
                    type="button"
                    className="fwTabClose"
                    aria-label={`关闭 ${shortName}`}
                    onClick={() => closeTab(key)}
                  >
                    <X size={11} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <div className="fwBar">
          <button type="button" onClick={() => setFile(undefined)} title="返回文件列表">
            <ChevronLeft />
          </button>
          <Icon className="fwBarIcon" />
          <span className="fwBarPath" title={file.path}>{file.path}</span>
          {asset?.size != null && <small className="fwBarSize mono">{fmtSize(asset.size)}</small>}
          {onComposeFeedback && (
            <button
              type="button"
              title="将此文件路径引用到主对话"
              onClick={() => onComposeFeedback(`请结合文件 \`${file.path}\` 协助处理：`)}
            >
              <Quote size={13} />
            </button>
          )}

          {isPreviewable && (
            <div className="fwSeg" role="tablist" aria-label="显示模式">
              <button
                type="button"
                role="tab"
                aria-selected={renderMode === 'preview'}
                className={renderMode === 'preview' ? 'isActive' : ''}
                onClick={() => setRenderMode('preview')}
              >
                <Eye />
                预览
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={renderMode === 'source'}
                className={renderMode === 'source' ? 'isActive' : ''}
                onClick={() => setRenderMode('source')}
              >
                <Code2 />
                源码
              </button>
            </div>
          )}

          {(isHtmlFile || asset?.kind === 'html') && renderMode === 'preview' && (
            <>
              <button
                type="button"
                className={designMode ? 'isActive' : ''}
                title="Design Mode：点选页面元素并回传上下文微调"
                aria-pressed={designMode}
                onClick={() => {
                  setDesignMode(v => !v);
                  if (designMode) setSelectedEl(null);
                }}
              >
                <Crosshair />
              </button>
              <div className="fwSeg">
                <button
                  type="button"
                  className={viewport === 'desktop' ? 'isActive' : ''}
                  title="桌面宽度"
                  onClick={() => setViewport('desktop')}
                >
                  <Monitor />
                </button>
                <button
                  type="button"
                  className={viewport === 'mobile' ? 'isActive' : ''}
                  title="手机宽度 (390px)"
                  onClick={() => setViewport('mobile')}
                >
                  <Smartphone />
                </button>
              </div>
            </>
          )}

          {copyable && (!isPreviewable || renderMode === 'source') && (
            <button
              type="button"
              className={wrap ? 'isActive' : ''}
              title="自动换行"
              onClick={() => setWrap((v) => !v)}
            >
              <WrapText />
            </button>
          )}

          {copyable && (
            <button
              type="button"
              title={copied ? '已复制' : '复制'}
              onClick={() =>
                void navigator.clipboard.writeText(formattedText!).then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1400);
                })
              }
            >
              {copied ? <Check /> : <Copy />}
            </button>
          )}

          {file.type === 'chat' && file.owner && file.turnId && asset?.kind === 'html' && (
            <button
              type="button"
              title="独立窗口打开"
              onClick={() =>
                void agentCall(file.owner!, 'preview', { id: file.turnId, path: file.path }).catch((e) =>
                  setPreviewError(reason(e)),
                )
              }
            >
              <ArrowUpRight />
            </button>
          )}

          {file.type === 'chat' && file.owner && file.turnId && file.fileId && (
            <button
              type="button"
              title="导出文件"
              onClick={() => void agentCall(file.owner!, 'export', { id: file.turnId, fileId: file.fileId })}
            >
              <Download />
            </button>
          )}

          <button type="button" title="刷新" onClick={() => reload((v) => v + 1)}>
            <RotateCw />
          </button>
        </div>

        {file.path.includes('/') && (
          <div className="fwBreadcrumbs" aria-label="文件路径面包屑">
            {file.path.split('/').map((seg, idx, arr) => (
              <span key={idx}>
                {idx > 0 && ' / '}
                {idx === arr.length - 1 ? <strong>{seg}</strong> : seg}
              </span>
            ))}
          </div>
        )}

        {lineComments.length > 0 && onComposeFeedback && (
          <div className="fwCommentBar" data-testid="file-line-comments-bar">
            <span>已累积 {lineComments.length} 条源码行评</span>
            <div className="grow" />
            <button type="button" className="minor" onClick={() => setLineComments([])}>清空</button>
            {run && (
              <button
                type="button"
                className="minor"
                disabled={scopeBusy}
                onClick={() => void handleDispatchLineComments(true)}
                title="调用后端 /micro-iterate/scope 签发受控微调作用域后回传"
              >
                <ShieldCheck size={12} /> {scopeBusy ? '签发中…' : '签发微调作用域并回传'}
              </button>
            )}
            <button type="button" className="minor isPrimary" onClick={() => void handleDispatchLineComments(false)}>
              <Send size={12} /> 引用回对话
            </button>
          </div>
        )}

        {scopePreview && (
          <div className="fwScopeBanner" data-testid="micro-iterate-scope-banner">
            <strong>
              <ShieldCheck size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />
              已签发受控微调作用域：{scopePreview.confirmedScopeId}
            </strong>
            <small className="mono">
              授权写入范围：{scopePreview.allowedWritePaths.join('、') || '按评论文件限定'}
              {scopePreview.invalidatesDownstream?.length
                ? ` · 修改后将自动作废下游：${scopePreview.invalidatesDownstream.join('、')}`
                : ''}
            </small>
          </div>
        )}

        {previewError && <p className="inset alert">{previewError}</p>}

        {selectedEl && (
          <div className="fwDesignDrawer" data-testid="design-mode-drawer">
            <div className="fwDesignHead">
              <Crosshair size={13} />
              <code className="mono">{selectedEl.selector || selectedEl.tagName}</code>
              <div className="grow" />
              <button type="button" title="取消选择" onClick={() => setSelectedEl(null)}>
                <X size={13} />
              </button>
            </div>
            {selectedEl.text && <div className="fwDesignMeta">文本：{selectedEl.text}</div>}
            <div className="fwDesignActions">
              <input
                type="text"
                aria-label="对选中元素的修改要求"
                value={designNote}
                onChange={e => setDesignNote(e.target.value)}
                placeholder="输入对这个元素的修改意见，回车回传给 Agent…"
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    sendDesignSelection();
                  }
                }}
              />
              {onComposeFeedback && (
                <button type="button" className="minor isPrimary" onClick={sendDesignSelection}>
                  <Send size={12} />
                  带上下文微调
                </button>
              )}
            </div>
          </div>
        )}

        {isHtmlFile && renderMode === 'preview' && (file.type === 'chat' || file.type === 'disk') ? (
          <div className={`fwWebStage${viewport === 'mobile' ? ' isMobile' : ''}`}>
            <HtmlPreviewFrame
              file={file}
              projectId={project?.id}
              html={asset?.text ?? ''}
              title={file.path}
              reloadKey={version}
              designMode={designMode}
              onElementSelect={setSelectedEl}
            />
          </div>
        ) : rawAsset.error ? (
          <p className="inset alert">{rawAsset.error}</p>
        ) : !asset ? (
          <div className="fwLoading">读取中…</div>
        ) : asset.kind === 'html' && renderMode === 'preview' ? (
          <div className={`fwWebStage${viewport === 'mobile' ? ' isMobile' : ''}`}>
            <HtmlPreviewFrame
              file={file}
              projectId={project?.id}
              html={asset.text ?? ''}
              title={file.path}
              reloadKey={version}
              designMode={designMode}
              onElementSelect={setSelectedEl}
            />
          </div>
        ) : asset.kind === 'image' && renderMode === 'preview' && asset.dataUrl ? (
          <div className="scroll fwImageStage">
            <img src={asset.dataUrl} alt={file.path} />
          </div>
        ) : asset.kind === 'pdf' && asset.dataUrl ? (
          <PdfPreview dataUrl={asset.dataUrl} title={file.path} />
        ) : asset.kind === 'video' && asset.dataUrl ? (
          <div className="fwMediaStage">
            <video controls src={asset.dataUrl} />
          </div>
        ) : asset.kind === 'audio' && asset.dataUrl ? (
          <div className="fwMediaStage">
            <audio controls src={asset.dataUrl} />
          </div>
        ) : asset.kind === 'table' && renderMode === 'preview' && asset.sheets ? (
          <SheetPreview sheets={asset.sheets} />
        ) : asset.kind === 'markdown' && renderMode === 'preview' ? (
          <div className="scroll fwMarkdownStage">
            <MarkdownBody text={asset.text ?? ''} />
          </div>
        ) : asset.kind === 'binary' ? (
          <div className="fwBinaryCard">
            <FileText />
            <strong>{file.path}</strong>
            <p>{asset.note || '二进制文件'}</p>
            {asset.size != null && <small className="mono">{fmtSize(asset.size)}</small>}
          </div>
        ) : (
          <CodeBlock
            text={formattedText ?? ''}
            wrap={wrap}
            filePath={file.path}
            comments={lineComments}
            canComment={Boolean(onComposeFeedback)}
            onAddComment={item => setLineComments(prev => [...prev, { ...item, id: `lc-${Date.now()}-${prev.length}` }])}
            onDeleteComment={id => setLineComments(prev => prev.filter(c => c.id !== id))}
          />
        )}

        {asset?.truncated && !(asset.kind === 'html' && renderMode === 'preview') && (
          <p className="paneFootnote">仅显示前部内容，可导出保存完整文件。</p>
        )}
      </div>
    );
  }

  // --- Unified File & Web Explorer ---
  const showOutputs = category === 'all' || category === 'outputs';
  const showWeb = category === 'all' || category === 'web';
  const showDisk = category === 'all' || category === 'disk';
  const showDocs = category === 'all' || category === 'docs';
  const q = filter.trim().toLowerCase();
  const filteredChatFiles = q
    ? chatFiles.filter((c) => c.item.path.toLowerCase().includes(q))
    : chatFiles;

  return (
    <div className="scroll padded fwExplorer">
      <div className="fwTopControls">
        <div className="fwFilterPills" role="tablist" aria-label="文件分类">
          {(
            [
              ['all', '全部'],
              ['outputs', `产出${chatFiles.length ? ` ${chatFiles.length}` : ''}`],
              ['web', '网页'],
              ['disk', '目录'],
              ['docs', '文档'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={category === id}
              className={category === id ? 'isActive' : ''}
              onClick={() => setCategory(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="fileFilter fwSearchBox">
          <Search />
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="搜索文件或输入 localhost 端口…"
            aria-label="筛选文件"
          />
        </label>
      </div>

      {previewError && <p className="alert">{previewError}</p>}

      {/* Web & Live App Preview Section */}
      {showWeb && (livePreviewUrl || automatic?.previewAvailable || chatWebPages.length > 0 || category === 'web') && (
        <section className="fileSection fwWebCard">
          <div className="subhead">
            <strong className="sectionTitleWithIcon">
              <Globe />
              网页预览
            </strong>
            {(livePreviewUrl || automatic?.previewAvailable) && (
              <button
                type="button"
                className="fwLiveBtn"
                disabled={previewBusy}
                onClick={() => void toggleLivePreview()}
              >
                {livePreviewUrl ? <Square /> : <Play />}
                {livePreviewUrl ? '停止服务' : '启动应用预览'}
              </button>
            )}
          </div>

          {livePreviewUrl && (
            <button
              type="button"
              className="row chatFileRow fwLiveRow"
              onClick={() => setFile({ type: 'live-url', path: livePreviewUrl, url: livePreviewUrl })}
            >
              <MonitorPlay />
              <span className="chatFileMeta">
                <b>运行中应用预览</b>
                <small className="mono">{livePreviewUrl}</small>
              </span>
              <ArrowUpRight className="fwRowArrow" />
            </button>
          )}

          {chatWebPages.map(({ item, turnId, owner }) => (
            <button
              key={item.id}
              type="button"
              className="row chatFileRow"
              onClick={() => {
                setRenderMode('preview');
                setFile({ type: 'chat', path: item.path, turnId, fileId: item.id, owner });
              }}
            >
              <Globe />
              <span className="chatFileMeta">
                <b>{item.path}</b>
                <small>点击直接在右侧渲染网页</small>
              </span>
              <Eye className="fwRowArrow" />
            </button>
          ))}

          {category === 'web' && (
            <form
              className="fwUrlForm"
              onSubmit={(e) => {
                e.preventDefault();
                openLocalhostUrl();
              }}
            >
              <input
                type="text"
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                placeholder="输入本机地址，如 localhost:3000"
                aria-label="本机预览地址"
              />
              <button type="submit" className="minor">打开</button>
            </form>
          )}
        </section>
      )}

      {/* Chat Produced Files */}
      {showOutputs && filteredChatFiles.length > 0 && (
        <section className="fileSection">
          <div className="subhead">
            <strong className="sectionTitleWithIcon">
              <Sparkles />
              对话产出
            </strong>
            <small>{filteredChatFiles.length}</small>
          </div>
          <div className="chatFileList">
            {filteredChatFiles.map(({ item, turnId, owner }) => {
              const Icon = fileIcon(item.path);
              return (
                <button
                  key={item.id}
                  type="button"
                  className="row chatFileRow"
                  onClick={() => {
                    setRenderMode('preview');
                    setFile({ type: 'chat', path: item.path, turnId, fileId: item.id, owner });
                  }}
                >
                  <Icon />
                  <span className="chatFileMeta">
                    <b>{item.path}</b>
                    <small>
                      {fmtSize(item.size)} · {item.check.summary}
                      {item.version > 1 ? ` · v${item.version}` : ''}
                    </small>
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Local Folder */}
      {showDisk && (
        <section className="fileSection">
          <div className="subhead">
            <strong>本地目录</strong>
            {dir && (
              <button type="button" title="刷新目录" onClick={() => reload((v) => v + 1)}>
                <RotateCw />
              </button>
            )}
          </div>
          {dir ? (
            <DirectoryTree
              key={version}
              dir={dir}
              projectId={project?.id}
              filter={filter}
              open={(path) => {
                setRenderMode('preview');
                setFile({ path, type: 'disk' });
              }}
            />
          ) : (
            <div className="emptyCard">
              <p>选择本地目录后，可直接预览代码、网页、图片、PDF 与表格。</p>
              <button type="button" className="minor" onClick={pick}>
                <FolderOpen />
                打开目录
              </button>
            </div>
          )}
        </section>
      )}

      {/* Project Docs & Delivery Archive */}
      {showDocs && project && (
        <section className="fileSection">
          <div className="subhead">
            <strong>项目与交付</strong>
          </div>
          <button
            type="button"
            className="row"
            onClick={() => {
              setRenderMode('preview');
              setFile({ type: 'source', path: project.source?.filename ?? '需求.md' });
            }}
          >
            <FileText />
            <span>{project.source?.filename ?? '需求原文'}</span>
          </button>
          {run?.artifacts
            ?.filter((a) => !q || a.name.toLowerCase().includes(q))
            .map((a) => {
              const Icon = fileIcon(a.name);
              return (
                <button
                  key={a.name}
                  type="button"
                  className="row"
                  onClick={() => {
                    setRenderMode('preview');
                    setFile({ type: 'artifact', path: a.name });
                  }}
                >
                  <Icon />
                  <span>{a.name}</span>
                </button>
              );
            })}
          {manifest.value?.files
            .filter((f) => !q || f.path.toLowerCase().includes(q))
            .map((f) => {
              const Icon = fileIcon(f.path);
              return (
                <button
                  key={f.path}
                  type="button"
                  className="row"
                  onClick={() => {
                    setRenderMode('preview');
                    setFile({ type: 'zip', path: f.path });
                  }}
                >
                  <Icon />
                  <span>{f.path}</span>
                </button>
              );
            })}
        </section>
      )}
    </div>
  );
}

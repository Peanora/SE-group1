import { useMemo, useState } from 'react';
import { Check, ChevronRight, Copy, FileCode2, MessageSquarePlus, Send, Trash2, WrapText } from 'lucide-react';

type Row = { text: string; old?: number; next?: number; tone: string; hunkHeader?: string };
type Section = { title: string; rows: Row[]; added: number; removed: number };

export type PatchAnnotation = {
  id: string;
  path: string;
  side: 'old' | 'new';
  line: number;
  lineText: string;
  hunkHeader: string;
  comment: string;
};

export function parsePatch(patch: string): Section[] {
  const files: Section[] = [];
  let file: Section | undefined;
  let before = 0;
  let after = 0;
  let inBlock = false;
  let currentHunk = '';
  for (const text of patch.replace(/\r\n/g, '\n').split('\n')) {
    if (text.startsWith('diff --git ')) {
      file = { title: text.split(' b/').at(-1) || text, rows: [], added: 0, removed: 0 };
      files.push(file);
      inBlock = false;
      currentHunk = '';
      continue;
    }
    if (!file) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      inBlock = true;
      currentHunk = text;
      file.rows.push({ text, tone: 'hunk', hunkHeader: text });
    } else if (!inBlock) {
      if (text.startsWith('+++ b/')) file.title = text.slice(6).trimEnd();
      else if (!/^(index |--- |\+\+\+ )/.test(text)) file.rows.push({ text, tone: 'info' });
    } else if (text.startsWith('+')) {
      file.added++;
      file.rows.push({ text, next: after++, tone: 'add', hunkHeader: currentHunk });
    } else if (text.startsWith('-')) {
      file.removed++;
      file.rows.push({ text, old: before++, tone: 'del', hunkHeader: currentHunk });
    } else if (text.startsWith(' ')) {
      file.rows.push({ text, old: before++, next: after++, tone: '', hunkHeader: currentHunk });
    } else if (text) file.rows.push({ text, tone: 'info' });
  }
  return files;
}

export function formatAnnotationsForComposer(annotations: PatchAnnotation[]): string {
  if (!annotations.length) return '';
  const lines = [
    `请根据以下 ${annotations.length} 处代码 Diff 行级批注做局部微调（仅修改相关文件与位置）：`,
    '',
  ];
  annotations.forEach((item, idx) => {
    lines.push(`${idx + 1}. \`${item.path}\`:${item.line} (${item.side === 'old' ? '旧行' : '新行'})`);
    if (item.lineText) lines.push(`   参考行：\`${item.lineText.trim().slice(0, 160)}\``);
    lines.push(`   修改意见：${item.comment}`);
  });
  return lines.join('\n');
}

function rowAnchorKey(filePath: string, row: Row): string | null {
  if (row.tone === 'hunk' || row.tone === 'info') return null;
  if (row.next !== undefined) return `${filePath}:new:${row.next}`;
  if (row.old !== undefined) return `${filePath}:old:${row.old}`;
  return null;
}

function FilePatch({
  file,
  initial,
  annotations,
  canAnnotate,
  onAddAnnotation,
  onDeleteAnnotation,
}: {
  file: Section;
  initial: boolean;
  annotations: PatchAnnotation[];
  canAnnotate: boolean;
  onAddAnnotation: (item: Omit<PatchAnnotation, 'id'>) => void;
  onDeleteAnnotation: (id: string) => void;
}) {
  const [open, setOpen] = useState(initial);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftComment, setDraftComment] = useState('');

  const byKey = useMemo(() => {
    const map = new Map<string, PatchAnnotation[]>();
    for (const ann of annotations) {
      if (ann.path !== file.title) continue;
      const key = `${ann.path}:${ann.side}:${ann.line}`;
      const list = map.get(key) || [];
      list.push(ann);
      map.set(key, list);
    }
    return map;
  }, [annotations, file.title]);

  const fileNoteCount = annotations.filter(a => a.path === file.title).length;

  return (
    <section className="filePatch">
      <button type="button" className="patchTitle" aria-expanded={open} onClick={() => setOpen(!open)} title={file.title}>
        <ChevronRight className={open ? 'expandedIcon' : ''} />
        <FileCode2 />
        <span>{file.title}</span>
        {fileNoteCount > 0 && <span className="patchNoteBadge">{fileNoteCount} 批注</span>}
        <b className="plusLines">+{file.added}</b>
        <b className="minusLines">−{file.removed}</b>
      </button>
      {open && (
        <div className="patchRows">
          {file.rows.map((row, i) => {
            const key = rowAnchorKey(file.title, row);
            const rowNotes = key ? byKey.get(key) || [] : [];
            const isEditing = Boolean(key && editingKey === key);
            const side: 'old' | 'new' = row.next !== undefined ? 'new' : 'old';
            const lineNum = row.next ?? row.old ?? 0;

            return (
              <div key={i}>
                <div className={'patchRow ' + row.tone}>
                  <i>{row.old}</i>
                  <i>{row.next}</i>
                  {canAnnotate && key && (
                    <button
                      type="button"
                      className="patchAddNoteBtn"
                      title={`在第 ${lineNum} 行添加批注`}
                      onClick={() => {
                        setEditingKey(isEditing ? null : key);
                        setDraftComment('');
                      }}
                    >
                      <MessageSquarePlus size={12} />
                    </button>
                  )}
                  <code>{row.text}</code>
                </div>
                {rowNotes.map(note => (
                  <div key={note.id} className="patchNoteCard">
                    <span className="patchNoteText">
                      <strong>L{note.line}</strong> {note.comment}
                    </span>
                    <button
                      type="button"
                      className="patchNoteDel"
                      title="删除此条批注"
                      onClick={() => onDeleteAnnotation(note.id)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
                {isEditing && (
                  <div className="patchNoteEditor">
                    <textarea
                      aria-label={`批注 ${file.title} 第 ${lineNum} 行`}
                      value={draftComment}
                      onChange={e => setDraftComment(e.target.value)}
                      placeholder={`对 ${file.title}:${lineNum} 提出局部修改意见…`}
                      rows={2}
                      autoFocus
                    />
                    <div className="patchNoteEditorBar">
                      <button
                        type="button"
                        className="minor"
                        onClick={() => {
                          setEditingKey(null);
                          setDraftComment('');
                        }}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="minor isPrimary"
                        disabled={!draftComment.trim()}
                        onClick={() => {
                          const comment = draftComment.trim();
                          if (!comment) return;
                          onAddAnnotation({
                            path: file.title,
                            side,
                            line: lineNum,
                            lineText: row.text,
                            hunkHeader: row.hunkHeader || '',
                            comment,
                          });
                          setEditingKey(null);
                          setDraftComment('');
                        }}
                      >
                        保存批注
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function PatchViewer({
  text,
  onSendAnnotations,
}: {
  text: string;
  onSendAnnotations?: (formattedPrompt: string, annotations: PatchAnnotation[]) => void;
}) {
  const [wrap, setWrap] = useState(true);
  const [copy, setCopy] = useState('');
  const [annotations, setAnnotations] = useState<PatchAnnotation[]>([]);
  const files = useMemo(() => (text.length <= 240_000 ? parsePatch(text) : []), [text]);
  if (!files.length) return <pre className="source inset">{text}</pre>;

  const copyPatch = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopy('已复制');
    } catch {
      setCopy('复制失败');
    }
    window.setTimeout(() => setCopy(''), 1600);
  };

  const addAnnotation = (item: Omit<PatchAnnotation, 'id'>) => {
    setAnnotations(prev => [...prev, { ...item, id: `ann-${Date.now()}-${prev.length + 1}` }]);
  };

  const deleteAnnotation = (id: string) => {
    setAnnotations(prev => prev.filter(a => a.id !== id));
  };

  const sendAll = () => {
    if (!annotations.length || !onSendAnnotations) return;
    onSendAnnotations(formatAnnotationsForComposer(annotations), annotations);
    setAnnotations([]);
  };

  return (
    <>
      <div className="patchTools">
        <span>{files.length} 个文件</span>
        <b className="plusLines">+{files.reduce((sum, f) => sum + f.added, 0)}</b>
        <b className="minusLines">−{files.reduce((sum, f) => sum + f.removed, 0)}</b>
        <div className="grow" />
        <button type="button" title="自动换行" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>
          <WrapText />
        </button>
        <button type="button" title="复制全部差异" onClick={() => void copyPatch()}>
          {copy === '已复制' ? <Check /> : <Copy />}
          {copy}
        </button>
      </div>
      {annotations.length > 0 && onSendAnnotations && (
        <div className="patchReviewBar">
          <span>已添加 {annotations.length} 处行级批注</span>
          <div className="grow" />
          <button type="button" className="minor" onClick={() => setAnnotations([])}>
            清空
          </button>
          <button type="button" className="minor isPrimary" onClick={sendAll}>
            <Send size={12} />
            批量回传微调
          </button>
        </div>
      )}
      <div className={'scroll patchViewer' + (wrap ? ' wrapLines' : '')}>
        {files.map((file, i) => (
          <FilePatch
            key={file.title + i}
            file={file}
            initial={i < 6}
            annotations={annotations}
            canAnnotate={Boolean(onSendAnnotations)}
            onAddAnnotation={addAnnotation}
            onDeleteAnnotation={deleteAnnotation}
          />
        ))}
      </div>
    </>
  );
}

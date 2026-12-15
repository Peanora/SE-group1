import { useMemo, useState } from 'react';
import { Check, ChevronRight, Copy, FileCode2, WrapText } from 'lucide-react';

type Row = { text: string; old?: number; next?: number; tone: string };
type Section = { title: string; rows: Row[]; added: number; removed: number };

function parsePatch(patch: string): Section[] {
  const files: Section[] = [];
  let file: Section | undefined;
  let before = 0;
  let after = 0;
  let inBlock = false;
  for (const text of patch.replace(/\r\n/g, '\n').split('\n')) {
    if (text.startsWith('diff --git ')) {
      file = { title: text.split(' b/').at(-1) || text, rows: [], added: 0, removed: 0 };
      files.push(file);
      inBlock = false;
      continue;
    }
    if (!file) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      inBlock = true;
      file.rows.push({ text, tone: 'hunk' });
    } else if (!inBlock) {
      if (text.startsWith('+++ b/')) file.title = text.slice(6).trimEnd();
      else if (!/^(index |--- |\+\+\+ )/.test(text)) file.rows.push({ text, tone: 'info' });
    } else if (text.startsWith('+')) {
      file.added++;
      file.rows.push({ text, next: after++, tone: 'add' });
    } else if (text.startsWith('-')) {
      file.removed++;
      file.rows.push({ text, old: before++, tone: 'del' });
    } else if (text.startsWith(' ')) {
      file.rows.push({ text, old: before++, next: after++, tone: '' });
    } else if (text) file.rows.push({ text, tone: 'info' });
  }
  return files;
}

function FilePatch({ file, initial }: { file: Section; initial: boolean }) {
  const [open, setOpen] = useState(initial);
  return <section className="filePatch">
    <button className="patchTitle" aria-expanded={open} onClick={() => setOpen(!open)} title={file.title}>
      <ChevronRight className={open ? 'expandedIcon' : ''} />
      <FileCode2 /><span>{file.title}</span>
      <b className="plusLines">+{file.added}</b><b className="minusLines">−{file.removed}</b>
    </button>
    {open && <div className="patchRows">
      {file.rows.map((row, i) => <div key={i} className={'patchRow ' + row.tone}>
        <i>{row.old}</i><i>{row.next}</i><code>{row.text}</code>
      </div>)}
    </div>}
  </section>;
}

export function PatchViewer({ text }: { text: string }) {
  const [wrap, setWrap] = useState(true);
  const [copy, setCopy] = useState('');
  const files = useMemo(() => text.length <= 240_000 ? parsePatch(text) : [], [text]);
  if (!files.length) return <pre className="source inset">{text}</pre>;
  const copyPatch = async () => {
    try { await navigator.clipboard.writeText(text); setCopy('已复制'); }
    catch { setCopy('复制失败'); }
    window.setTimeout(() => setCopy(''), 1600);
  };
  return <>
    <div className="patchTools">
      <span>{files.length} 个文件</span>
      <b className="plusLines">+{files.reduce((sum, f) => sum + f.added, 0)}</b>
      <b className="minusLines">−{files.reduce((sum, f) => sum + f.removed, 0)}</b>
      <div className="grow" />
      <button title="自动换行" aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText /></button>
      <button title="复制全部差异" onClick={() => void copyPatch()}>{copy === '已复制' ? <Check /> : <Copy />}{copy}</button>
    </div>
    <div className={'scroll patchViewer' + (wrap ? ' wrapLines' : '')}>
      {files.map((file, i) => <FilePatch key={file.title + i} file={file} initial={i < 6} />)}
    </div>
  </>;
}

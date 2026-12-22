import { useMemo, useState } from 'react';
import { BookOpen, FileCode2, ListTree, X } from 'lucide-react';
import { formatTime } from '../studio/api';
import type { Message } from './bridge';
import type { AgentTurn } from './assistant/session';
import './transcript-nav.css';

export interface TranscriptChapter {
  id: string;
  anchorId: string;
  label: string;
  sublabel: string;
  tone: 'user' | 'running' | 'completed' | 'failed' | 'waiting';
  time: string;
  fileCount: number;
}

function summarizeLine(raw: string, max = 32): string {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '对话节点';
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function chapterToneForTurn(status: string): TranscriptChapter['tone'] {
  if (status === 'running') return 'running';
  if (['failed', 'stopped', 'interrupted', 'limited'].includes(status)) return 'failed';
  if (['approval', 'question', 'paused', 'ready'].includes(status)) return 'waiting';
  return 'completed';
}

export function TranscriptNavigator({
  messages,
  turns,
  onInspectFile,
}: {
  messages: Message[];
  turns: AgentTurn[];
  onInspectFile?: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'chapters' | 'receipts'>('chapters');
  const [activeAnchor, setActiveAnchor] = useState('');

  const chapters = useMemo<TranscriptChapter[]>(() => {
    const items: Array<{ time: string; chapter: TranscriptChapter }> = [];
    for (const m of messages) {
      if (m.role !== 'user') continue;
      items.push({
        time: m.time,
        chapter: {
          id: `m-${m.id}`,
          anchorId: `msg-${m.id}`,
          label: summarizeLine(m.text),
          sublabel: '用户指令',
          tone: 'user',
          time: m.time,
          fileCount: 0,
        },
      });
    }
    for (const t of turns) {
      const uniqueFiles = new Set(t.files.map(f => f.path)).size;
      const stageHint = t.proposal?.runId
        ? '工程交付'
        : t.workersLog.length > 0
          ? `${t.workersLog.length} 协作者`
          : uniqueFiles > 0
            ? `${uniqueFiles} 个文件`
            : '对话回合';
      items.push({
        time: t.created,
        chapter: {
          id: `t-${t.id}`,
          anchorId: `turn-${t.id}`,
          label: summarizeLine(t.goal),
          sublabel: stageHint,
          tone: chapterToneForTurn(t.status),
          time: t.created,
          fileCount: uniqueFiles,
        },
      });
    }
    return items.sort((a, b) => a.time.localeCompare(b.time)).map(i => i.chapter);
  }, [messages, turns]);

  const fileReceipts = useMemo(() => {
    const map = new Map<string, { path: string; version: number; size: number; summary?: string }>();
    for (const t of turns) {
      for (const f of t.files) {
        map.set(f.path, {
          path: f.path,
          version: f.version,
          size: f.size,
          summary: f.check?.summary,
        });
      }
    }
    return [...map.values()].reverse();
  }, [turns]);

  if (chapters.length < 2 && fileReceipts.length === 0) return null;

  const jumpTo = (anchorId: string) => {
    const el = document.getElementById(anchorId);
    if (!el) return;
    setActiveAnchor(anchorId);
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.classList.add('tn-flash-highlight');
    window.setTimeout(() => el.classList.remove('tn-flash-highlight'), 1400);
  };

  return (
    <div className={`tn-nav${open ? ' is-open' : ''}`} role="complementary" aria-label="长对话章节导航与文件回执" data-testid="transcript-navigator">
      {/* Compact Dot Minimap Rail */}
      <div className="tn-rail">
        <button
          type="button"
          className={`tn-toggle${open ? ' is-active' : ''}`}
          title={open ? '收起章节导航' : `对话章节导航（${chapters.length}）`}
          onClick={() => setOpen(v => !v)}
        >
          <ListTree size={14} />
        </button>
        <div className="tn-dots" role="navigation" aria-label="消息小地图">
          {chapters.slice(-24).map(ch => (
            <button
              key={ch.id}
              type="button"
              className={`tn-dot is-${ch.tone}${activeAnchor === ch.anchorId ? ' is-current' : ''}`}
              title={`${ch.label} · ${ch.sublabel}`}
              aria-label={`跳转到 ${ch.label}`}
              onClick={() => jumpTo(ch.anchorId)}
            />
          ))}
        </div>
        {fileReceipts.length > 0 && (
          <button
            type="button"
            className="tn-receipt-badge"
            title={`查看本会话全部 ${fileReceipts.length} 份文件变更回执`}
            onClick={() => {
              setTab('receipts');
              setOpen(true);
            }}
          >
            <FileCode2 size={12} />
            <span>{fileReceipts.length}</span>
          </button>
        )}
      </div>

      {/* Expanded Drawer */}
      {open && (
        <div className="tn-drawer">
          <div className="tn-drawer-head">
            <div className="tn-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'chapters'}
                className={tab === 'chapters' ? 'is-active' : ''}
                onClick={() => setTab('chapters')}
              >
                <BookOpen size={12} /> 章节 ({chapters.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'receipts'}
                className={tab === 'receipts' ? 'is-active' : ''}
                onClick={() => setTab('receipts')}
              >
                <FileCode2 size={12} /> 文件回执 ({fileReceipts.length})
              </button>
            </div>
            <button type="button" className="tn-close" aria-label="收起导航" onClick={() => setOpen(false)}>
              <X size={13} />
            </button>
          </div>

          {tab === 'chapters' ? (
            <ol className="tn-chapter-list">
              {chapters.map((ch, idx) => (
                <li key={ch.id}>
                  <button
                    type="button"
                    className={`tn-chapter-row${activeAnchor === ch.anchorId ? ' is-current' : ''}`}
                    onClick={() => jumpTo(ch.anchorId)}
                  >
                    <i className={`tn-bullet is-${ch.tone}`} />
                    <span className="tn-chapter-body">
                      <strong>{idx + 1}. {ch.label}</strong>
                      <small>
                        {ch.sublabel} · {formatTime(ch.time)}
                        {ch.fileCount > 0 ? ` · ${ch.fileCount} 文件` : ''}
                      </small>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          ) : (
            <div className="tn-receipt-list">
              {fileReceipts.length === 0 ? (
                <p className="tn-empty">当前会话尚未产生文件变更回执。</p>
              ) : (
                fileReceipts.map(r => (
                  <button
                    key={r.path}
                    type="button"
                    className="tn-receipt-row"
                    onClick={() => onInspectFile?.(r.path)}
                  >
                    <FileCode2 size={13} />
                    <span className="tn-chapter-body">
                      <strong className="mono">{r.path}</strong>
                      <small>v{r.version}{r.summary ? ` · ${r.summary}` : ''}</small>
                    </span>
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

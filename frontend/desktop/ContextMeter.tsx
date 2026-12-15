import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, Database, Layers, RefreshCw, Zap } from 'lucide-react';
import { formatTokens, formatWindowK, type ContextSnapshot } from './bridge';

type AnchorRect = { right: number; bottom: number; maxHeight: number };

function computeRightAnchor(el: HTMLElement | null, width = 376): AnchorRect | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const right = Math.max(12, Math.min(window.innerWidth - r.right, window.innerWidth - width - 12));
  const bottom = window.innerHeight - r.top + 8;
  const maxHeight = Math.max(240, Math.min(520, r.top - 24));
  return { right, bottom, maxHeight };
}

export function ContextMeter({
  snapshot,
  onRefresh,
}: {
  snapshot: ContextSnapshot | null;
  onRefresh: () => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const [expandedId, setExpandedId] = useState<string>('');

  useEffect(() => {
    if (!open) return;
    const sync = () => setAnchor(computeRightAnchor(triggerRef.current, 376));
    sync();
    window.addEventListener('resize', sync);
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && (triggerRef.current?.contains(target) || popRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('resize', sync);
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const actualInput = snapshot?.lastUsage?.inputTokens ?? null;
  const estimated = snapshot?.totalEstimatedTokens ?? 0;
  const usedTokens = actualInput !== null ? actualInput : estimated;
  const windowLimit = snapshot?.contextWindow ?? null;
  const rawPct = windowLimit && windowLimit > 0 ? (usedTokens / windowLimit) * 100 : null;
  const pct = rawPct !== null ? Math.min(100, Math.round(rawPct)) : null;
  const pctLabel =
    rawPct === null ? formatTokens(usedTokens) : rawPct > 0 && rawPct < 1 ? '<1%' : `${pct}%`;

  const tone = pct === null ? 'neutral' : pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : 'ok';
  const radius = 6.5;
  const circumference = 2 * Math.PI * radius;
  const visualPct = rawPct !== null ? Math.min(100, rawPct > 0 ? Math.max(3, rawPct) : 0) : 22;
  const dashOffset = circumference * (1 - visualPct / 100);

  const cacheHitRate = snapshot?.sessionTotals.cacheHitRate ?? null;
  const lastCacheRead = snapshot?.lastUsage?.cacheReadTokens ?? null;
  const lastCacheWrite = snapshot?.lastUsage?.cacheWriteTokens ?? null;

  const sections = snapshot?.sections;
  const secTotal = Math.max(1, estimated);
  const composition = sections
    ? [
        { key: 'system', label: '系统指令', tokens: sections.system.tokens, color: 'var(--ctx-sys)' },
        {
          key: 'source',
          label: sections.source.truncated ? '需求原文 (已截断)' : '需求原文',
          tokens: sections.source.tokens,
          color: 'var(--ctx-src)',
        },
        {
          key: 'run',
          label: `运行与任务 (${sections.runSummary.tasks} 任务)`,
          tokens: sections.runSummary.tokens,
          color: 'var(--ctx-run)',
        },
        {
          key: 'history',
          label: `近期对话 (${sections.history.includedTurns}/${sections.history.totalTurns})`,
          tokens: sections.history.tokens,
          color: 'var(--ctx-hist)',
        },
      ]
    : [];

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={'ctxTrigger tone-' + tone + (open ? ' isOpen' : '')}
        aria-label="查看上下文与缓存"
        aria-expanded={open}
        title={
          windowLimit
            ? `上下文占用 ${formatTokens(usedTokens)} / ${formatWindowK(windowLimit)} (${pct}%)${
                cacheHitRate !== null ? ` · 缓存命中 ${cacheHitRate}%` : ''
              }`
            : `预估上下文 ${formatTokens(usedTokens)} tokens`
        }
        onClick={() => {
          if (!open) onRefresh();
          setOpen((v) => !v);
        }}
      >
        <svg className="ctxRingSvg" viewBox="0 0 18 18" aria-hidden="true">
          <circle className="ctxRingTrack" cx="9" cy="9" r={radius} />
          <circle
            className="ctxRingFill"
            cx="9"
            cy="9"
            r={radius}
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
          />
        </svg>
        <span className="ctxTriggerText">{pctLabel}</span>
        {cacheHitRate !== null && (
          <span className="ctxCacheChip" title={`会话提示词缓存命中率 ${cacheHitRate}%`}>
            <Zap />
            {cacheHitRate}%
          </span>
        )}
      </button>

      {open &&
        anchor &&
        createPortal(
          <div
            ref={popRef}
            className="deskPopover ctxPopover"
            role="dialog"
            aria-label="上下文与提示词缓存详情"
            style={{
              right: `${anchor.right}px`,
              bottom: `${anchor.bottom}px`,
              maxHeight: `${anchor.maxHeight}px`,
            }}
          >
            <div className="ctxHead">
              <div>
                <div className="ctxHeadTitle">
                  <Layers />
                  <strong>上下文与缓存</strong>
                </div>
                <small>
                  {snapshot?.providerName ? `${snapshot.providerName} · ` : ''}
                  {snapshot?.modelId || '未指定模型'}
                  {windowLimit ? ` · 窗口 ${formatWindowK(windowLimit)}` : ' · 窗口上限未知'}
                </small>
              </div>
              <button type="button" className="popIconBtn" title="刷新上下文统计" onClick={onRefresh}>
                <RefreshCw />
              </button>
            </div>

            <div className="popScroll ctxBody">
              <div className="ctxSummaryBox">
                <div className="ctxSummaryRow">
                  <span>{actualInput !== null ? '最近一次实测输入' : '下一轮预估上下文'}</span>
                  <strong className="mono">
                    {formatTokens(usedTokens)}
                    {windowLimit ? ` / ${formatWindowK(windowLimit)}` : ' tok'}
                    {pct !== null ? ` (${pct}%)` : ''}
                  </strong>
                </div>
                <div className="ctxBarTrack" aria-hidden="true">
                  {composition.map((item) => (
                    <span
                      key={item.key}
                      style={{
                        width: `${Math.max(item.tokens > 0 ? 2 : 0, Math.round((item.tokens / secTotal) * 100))}%`,
                        background: item.color,
                      }}
                    />
                  ))}
                </div>
                <div className="ctxBreakdownList">
                  {composition.map((item) => (
                    <div key={item.key} className="ctxBreakRow">
                      <span className="ctxBreakName">
                        <i style={{ background: item.color }} />
                        {item.label}
                      </span>
                      <span className="mono ctxBreakVal">{formatTokens(item.tokens)}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="ctxCachePanel">
                <div className="ctxSectionTitle">
                  <Database />
                  <span>提示词缓存 (Prompt Cache)</span>
                  {cacheHitRate !== null && <em className="ctxCacheBadge">命中 {cacheHitRate}%</em>}
                </div>
                <div className="ctxMetricGrid">
                  <div className="ctxMetricCell">
                    <small>上次缓存读取</small>
                    <strong className="mono">
                      {lastCacheRead !== null ? formatTokens(lastCacheRead) : '未回报'}
                    </strong>
                  </div>
                  <div className="ctxMetricCell">
                    <small>上次缓存写入</small>
                    <strong className="mono">
                      {lastCacheWrite !== null ? formatTokens(lastCacheWrite) : '未回报'}
                    </strong>
                  </div>
                  <div className="ctxMetricCell">
                    <small>本轮累计输入</small>
                    <strong className="mono">
                      {snapshot?.sessionTotals.inputTokens != null
                        ? formatTokens(snapshot.sessionTotals.inputTokens)
                        : '—'}
                    </strong>
                  </div>
                  <div className="ctxMetricCell">
                    <small>本轮累计缓存命中</small>
                    <strong className="mono">
                      {snapshot?.sessionTotals.cacheReadTokens != null
                        ? formatTokens(snapshot.sessionTotals.cacheReadTokens)
                        : '未回报'}
                    </strong>
                  </div>
                </div>
                <p className="ctxFootnote">
                  {snapshot?.sessionTotals.calls
                    ? `本会话已记录 ${snapshot.sessionTotals.calls} 次主管回复；仅在模型或 CLI 回报真实缓存字段时计入命中率，不估算填零。`
                    : '发送首次主管咨询后，将展示该模型回报的真实输入、输出与提示词缓存命中数据。'}
                </p>
              </div>

              {snapshot && snapshot.previewItems.length > 0 && (
                <div className="ctxSlices">
                  <div className="ctxSectionTitle">
                    <span>上下文内容检视</span>
                    <small>点击展开实际注入内容</small>
                  </div>
                  {snapshot.previewItems.map((item) => {
                    const isOpen = expandedId === item.id;
                    return (
                      <div key={item.id} className={'ctxSliceItem' + (isOpen ? ' isOpen' : '')}>
                        <button
                          type="button"
                          className="ctxSliceToggle"
                          onClick={() => setExpandedId(isOpen ? '' : item.id)}
                        >
                          <ChevronRight className="ctxSliceCaret" />
                          <span className="ctxSliceInfo">
                            <strong>{item.title}</strong>
                            <small>{item.detail}</small>
                          </span>
                          <span className="mono ctxSliceTok">{formatTokens(item.tokens)}</span>
                        </button>
                        {isOpen && <pre className="ctxSlicePre">{item.snippet}</pre>}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

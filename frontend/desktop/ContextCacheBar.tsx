import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, Database, Layers, RefreshCw, Zap } from 'lucide-react';
import type { AutomaticDeliveryStatus, RunRecord } from '../studio/types';
import { formatTokens, formatWindowK, type ContextSnapshot } from './bridge';
import type { AgentTurn } from './assistant/session';

type AnchorRect = { right: number; top?: number; bottom?: number; maxHeight: number };

function computeAnchor(el: HTMLElement | null, width = 416): AnchorRect | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const right = Math.max(12, Math.min(window.innerWidth - r.right, window.innerWidth - width - 12));
  const below = window.innerHeight - r.bottom - 18;
  const above = r.top - 18;
  return below >= above
    ? { right, top: r.bottom + 8, maxHeight: Math.min(580, below) }
    : { right, bottom: window.innerHeight - r.top + 8, maxHeight: Math.min(580, above) };
}

type BarEntry = {
  id: string;
  label: string;
  input: number;
  cached: number;
  output: number;
};

export function ContextCacheBar({
  snapshot,
  turns,
  run,
  automatic,
  onRefresh,
}: {
  snapshot: ContextSnapshot | null;
  turns: AgentTurn[];
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  onRefresh: () => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const [expandedId, setExpandedId] = useState('');

  useEffect(() => {
    if (!open) return;
    const sync = () => setAnchor(computeAnchor(triggerRef.current, 416));
    sync();
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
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
      window.removeEventListener('scroll', sync, true);
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const telemetry = useMemo(() => {
    const turnCalls = turns.flatMap((t) => t.calls);
    let turnInput = 0;
    let turnOutput = 0;
    let turnCached = 0;
    let turnCacheReceipts = 0;
    let latestSingleContext: number | null = null;
    let reportedContextWindow: number | null = null;
    let hasNativeMultiStepEstimateFallback = false;

    for (const c of turnCalls) {
      if (c.inputTokens != null) turnInput += c.inputTokens;
      if (c.outputTokens != null) turnOutput += c.outputTokens;
      if (c.cachedInputTokens != null) {
        turnCached += c.cachedInputTokens;
        turnCacheReceipts += 1;
      }
      if (c.modelContextWindow != null && c.modelContextWindow > 0) {
        reportedContextWindow = c.modelContextWindow;
      }
      if (c.contextTokens != null && c.contextTokens > 0) {
        // Exact single-request context window size reported by native Codex lastUsage
        latestSingleContext = c.contextTokens;
        hasNativeMultiStepEstimateFallback = false;
      } else if (c.executor !== 'native' && c.inputTokens != null && c.inputTokens > 0) {
        // Non-native calls are 1:1 single LLM requests, so inputTokens == context occupancy
        latestSingleContext = c.inputTokens;
        hasNativeMultiStepEstimateFallback = false;
      } else if (c.executor === 'native' && c.inputTokens != null && c.inputTokens > 0) {
        // Historical native turn without contextTokens: inputTokens is cumulative across multiple tool steps
        hasNativeMultiStepEstimateFallback = true;
      }
    }

    const runUsage = automatic?.usage ?? run?.automaticDelivery?.usage ?? null;
    const runInput = runUsage?.inputTokens ?? 0;
    const runOutput = runUsage?.outputTokens ?? 0;
    const runCached = runUsage?.cachedInputTokens ?? 0;
    const runHasCache = runUsage?.cachedInputTokens != null;
    const runCalls = runUsage?.calls ?? 0;

    const snapInput = snapshot?.sessionTotals.inputTokens ?? 0;
    const snapOutput = snapshot?.sessionTotals.outputTokens ?? 0;
    const snapCached = snapshot?.sessionTotals.cacheReadTokens ?? 0;
    const snapHasCache = snapshot?.sessionTotals.cacheReadTokens != null;
    const snapCalls = snapshot?.sessionTotals.calls ?? 0;

    const totalInput = turnInput + runInput + snapInput;
    const totalOutput = turnOutput + runOutput + snapOutput;
    const hasCacheData = turnCacheReceipts > 0 || runHasCache || snapHasCache;
    const totalCached =
      (turnCacheReceipts > 0 ? turnCached : 0) + (runHasCache ? runCached : 0) + (snapHasCache ? snapCached : 0);
    const totalCalls = turnCalls.length + runCalls + snapCalls;

    const cacheHitPct =
      hasCacheData && totalInput > 0
        ? Math.min(100, Math.round((totalCached / Math.max(totalInput, totalCached)) * 1000) / 10)
        : snapshot?.sessionTotals.cacheHitRate ?? null;

    const estimated = snapshot?.totalEstimatedTokens ?? 0;
    const contextWindow = reportedContextWindow ?? snapshot?.contextWindow ?? null;
    // Active single-request context occupancy (NEVER mix cumulative multi-step billing tokens with window size!)
    const activeContext =
      latestSingleContext !== null
        ? latestSingleContext
        : snapshot?.lastUsage?.inputTokens ?? estimated;
    const ctxPctRaw = contextWindow && contextWindow > 0 ? (activeContext / contextWindow) * 100 : null;
    const ctxPct = ctxPctRaw !== null ? Math.min(100, Math.round(ctxPctRaw)) : null;

    const bars: BarEntry[] = [];
    if (runUsage?.byStage?.length) {
      for (const st of runUsage.byStage) {
        if ((st.inputTokens ?? 0) > 0) {
          bars.push({
            id: 'stage-' + st.stage,
            label: st.label || st.stage,
            input: st.inputTokens ?? 0,
            cached: st.cachedInputTokens ?? 0,
            output: st.outputTokens ?? 0,
          });
        }
      }
    }
    const recentCalls = turnCalls.slice(-8);
    recentCalls.forEach((c, idx) => {
      if ((c.inputTokens ?? 0) > 0) {
        bars.push({
          id: `call-${idx}-${c.agent}`,
          label: `${c.agent || 'Agent'} #${turnCalls.length - recentCalls.length + idx + 1}`,
          input: c.inputTokens ?? 0,
          cached: c.cachedInputTokens ?? 0,
          output: c.outputTokens ?? 0,
        });
      }
    });

    return {
      totalInput,
      totalOutput,
      totalCached,
      hasCacheData,
      totalCalls,
      cacheHitPct,
      activeContext,
      contextWindow,
      ctxPct,
      estimated,
      hasNativeMultiStepEstimateFallback,
      bars: bars.slice(-8),
    };
  }, [turns, run, automatic, snapshot]);

  const tone =
    telemetry.ctxPct === null
      ? 'neutral'
      : telemetry.ctxPct >= 85
        ? 'danger'
        : telemetry.ctxPct >= 65
          ? 'warn'
          : 'ok';

  const sections = snapshot?.sections;
  const secTotal = Math.max(1, telemetry.estimated);
  const composition = sections
    ? [
        { key: 'system', label: '系统', tokens: sections.system.tokens, color: 'var(--ctx-sys)' },
        { key: 'source', label: '需求与文件', tokens: sections.source.tokens, color: 'var(--ctx-src)' },
        { key: 'run', label: '运行上下文', tokens: sections.runSummary.tokens, color: 'var(--ctx-run)' },
        { key: 'history', label: '对话历史', tokens: sections.history.tokens, color: 'var(--ctx-hist)' },
      ]
    : [];

  const donutR = 26;
  const donutCirc = 2 * Math.PI * donutR;
  const donutPct = telemetry.cacheHitPct ?? 0;
  const donutOffset = donutCirc * (1 - Math.min(100, Math.max(0, donutPct)) / 100);
  const uncachedInput = Math.max(0, telemetry.totalInput - telemetry.totalCached);
  const maxBarInput = Math.max(1, ...telemetry.bars.map((b) => b.input));

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`ccTrigger tone-${tone}${open ? ' isOpen' : ''}`}
        title="左侧为单次上下文窗口占用，右侧为提示词缓存命中率（越高越省 Token）"
        aria-label="查看上下文与缓存命中"
        aria-expanded={open}
        onClick={() => {
          if (!open) onRefresh();
          setOpen((v) => !v);
        }}
      >
        <span className="ccInlineMetric">
          <span className="ccMiniLabel">上下文</span>
          <span className="ccMiniTrack" aria-hidden="true">
            <span
              className="ccMiniFill"
              style={{
                width: `${telemetry.ctxPct !== null ? Math.max(telemetry.activeContext > 0 ? 3 : 0, telemetry.ctxPct) : 0}%`,
              }}
            />
          </span>
          <span className="ccMiniVal mono">
            {telemetry.ctxPct !== null
              ? `${telemetry.ctxPct}%`
              : telemetry.activeContext > 0
                ? formatTokens(telemetry.activeContext)
                : '0%'}
          </span>
        </span>

        <span className="ccSep" aria-hidden="true" />

        <span className={`ccInlineCache${telemetry.cacheHitPct !== null && telemetry.cacheHitPct > 0 ? ' isWarm' : ''}`}>
          <Zap />
          <span className="ccMiniLabel">命中</span>
          <span className="ccMiniVal mono">
            {telemetry.cacheHitPct !== null ? `${Math.round(telemetry.cacheHitPct)}%` : '—'}
          </span>
        </span>
      </button>

      {open &&
        anchor &&
        createPortal(
          <div
            ref={popRef}
            className="deskPopover ccPopover"
            role="dialog"
            aria-label="上下文占用与缓存命中可视化"
            style={{
              right: `${anchor.right}px`,
              ...(anchor.top !== undefined ? { top: `${anchor.top}px` } : { bottom: `${anchor.bottom}px` }),
              maxHeight: `${anchor.maxHeight}px`,
            }}
          >
            <div className="ccHead">
              <div className="ccHeadLeft">
                <Layers />
                <strong>上下文与缓存</strong>
                {telemetry.contextWindow && (
                  <span className="ccWindowBadge mono">{formatWindowK(telemetry.contextWindow)} 窗口</span>
                )}
              </div>
              <button type="button" className="popIconBtn" title="刷新统计" onClick={onRefresh}>
                <RefreshCw />
              </button>
            </div>

            <div className="popScroll ccBody">
              {/* Visual 1: Single-Request Context Window Occupancy */}
              <div className="ccCard">
                <div className="ccCardHead">
                  <span>当前上下文窗口</span>
                  <strong className="mono">
                    {formatTokens(telemetry.activeContext)}
                    {telemetry.contextWindow ? ` / ${formatWindowK(telemetry.contextWindow)}` : ' tok'}
                    {telemetry.ctxPct !== null ? ` (${telemetry.ctxPct}%)` : ''}
                  </strong>
                </div>
                <div className="ccStackedBar" aria-hidden="true">
                  {composition.length > 0 && telemetry.activeContext <= telemetry.estimated * 1.35 ? (
                    composition.map((seg) => (
                      <span
                        key={seg.key}
                        style={{
                          width: `${
                            telemetry.contextWindow
                              ? Math.max(seg.tokens > 0 ? 1 : 0, (seg.tokens / telemetry.contextWindow) * 100)
                              : Math.max(seg.tokens > 0 ? 3 : 0, (seg.tokens / secTotal) * 100)
                          }%`,
                          background: seg.color,
                        }}
                      />
                    ))
                  ) : (
                    <span
                      style={{
                        width: `${telemetry.ctxPct ?? 0}%`,
                        background:
                          tone === 'danger' ? 'var(--warn)' : tone === 'warn' ? 'var(--amber)' : 'var(--blue)',
                      }}
                    />
                  )}
                </div>
                {composition.length > 0 && (
                  <div className="ccLegend">
                    {composition.map((seg) => (
                      <span key={seg.key} className="ccLegendItem">
                        <i style={{ background: seg.color }} />
                        <span>{seg.label}</span>
                        <b className="mono">{formatTokens(seg.tokens)}</b>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Visual 2: Prompt Cache Hit Rate (Higher = Better Savings) */}
              <div className="ccCard">
                <div className="ccCardHead">
                  <span className="ccTitleIcon">
                    <Database />
                    缓存命中率（越高越省）
                  </span>
                  <span className="ccCallsTag mono">{telemetry.totalCalls} 轮调用</span>
                </div>

                <div className="ccCacheVisual">
                  <div className="ccDonutWrap">
                    <svg viewBox="0 0 68 68" className="ccDonutSvg" aria-hidden="true">
                      <circle className="ccDonutTrack" cx="34" cy="34" r={donutR} />
                      <circle
                        className="ccDonutFill"
                        cx="34"
                        cy="34"
                        r={donutR}
                        strokeDasharray={donutCirc}
                        strokeDashoffset={donutOffset}
                      />
                    </svg>
                    <div className="ccDonutCenter">
                      <strong className="mono">
                        {telemetry.cacheHitPct !== null ? `${Math.round(telemetry.cacheHitPct)}%` : '—'}
                      </strong>
                      <small>命中</small>
                    </div>
                  </div>

                  <div className="ccCacheStats">
                    <div className="ccCacheCompareBar" aria-hidden="true">
                      <span
                        className="isHit"
                        style={{
                          width: `${
                            telemetry.totalInput > 0 ? (telemetry.totalCached / telemetry.totalInput) * 100 : 0
                          }%`,
                        }}
                      />
                      <span
                        className="isMiss"
                        style={{
                          width: `${
                            telemetry.totalInput > 0 ? (uncachedInput / telemetry.totalInput) * 100 : 0
                          }%`,
                        }}
                      />
                    </div>
                    <div className="ccStatRows">
                      <div>
                        <span><i className="dotHit" />缓存复用（已省）</span>
                        <strong className="mono">
                          {telemetry.hasCacheData ? formatTokens(telemetry.totalCached) : '未回报'}
                        </strong>
                      </div>
                      <div>
                        <span><i className="dotMiss" />新输入计算</span>
                        <strong className="mono">
                          {telemetry.totalInput > 0 ? formatTokens(uncachedInput) : '—'}
                        </strong>
                      </div>
                      <div>
                        <span><i className="dotOut" />累计输入 / 输出</span>
                        <strong className="mono">
                          {telemetry.totalInput > 0 || telemetry.totalOutput > 0
                            ? `${formatTokens(telemetry.totalInput)} / ${formatTokens(telemetry.totalOutput)}`
                            : '—'}
                        </strong>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Visual 3: Per-Call / Per-Stage Sparkbars */}
              {telemetry.bars.length > 0 && (
                <div className="ccCard">
                  <div className="ccCardHead">
                    <span>近期调用分布（含多步累计）</span>
                    <small>青色为缓存复用</small>
                  </div>
                  <div className="ccSparkList">
                    {telemetry.bars.map((b) => {
                      const totalW = Math.max(6, Math.round((b.input / maxBarInput) * 100));
                      const hitPct = b.input > 0 ? Math.min(100, Math.round((b.cached / b.input) * 100)) : 0;
                      return (
                        <div key={b.id} className="ccSparkRow">
                          <span className="ccSparkLabel" title={b.label}>{b.label}</span>
                          <div className="ccSparkTrack">
                            <div className="ccSparkTotal" style={{ width: `${totalW}%` }}>
                              <div className="ccSparkHit" style={{ width: `${hitPct}%` }} />
                            </div>
                          </div>
                          <span className="ccSparkVal mono">
                            {formatTokens(b.input)}
                            {hitPct > 0 ? ` · ${hitPct}%` : ''}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Collapsible Context Slices */}
              {snapshot && snapshot.previewItems.length > 0 && (
                <div className="ctxSlices">
                  <div className="ctxSectionTitle">
                    <span>上下文切片</span>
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

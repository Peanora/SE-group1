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
  detail?: string;
  id: string;
  label: string;
  input: number;
  cached: number;
  output: number;
};

export interface ComputedContextTelemetry {
  totalInput: number;
  totalOutput: number;
  totalCached: number;
  hasCacheData: boolean;
  totalCalls: number;
  cacheHitPct: number | null;
  activeContext: number;
  activeContextLabel: string;
  contextWindow: number | null;
  ctxPct: number | null;
  estimated: number;
  isNativeCumulativeFallback: boolean;
  coverage?: string;
  bars: BarEntry[];
}

export function computeContextTelemetry({
  snapshot,
  turns,
  run,
  automatic,
}: {
  snapshot: ContextSnapshot | null;
  turns: AgentTurn[];
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
}): ComputedContextTelemetry {
  const turnCalls = turns.flatMap((t) => t.calls);
  let turnInput = 0;
  let turnOutput = 0;
  let turnCached = 0;
  let turnCacheReceipts = 0;
  let latestTurnExactContext: number | null = null;
  let latestTurnNativeInput: number | null = null;
  let reportedContextWindow: number | null = null;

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
      latestTurnExactContext = c.contextTokens;
      latestTurnNativeInput = null;
    } else if (c.executor !== 'native' && c.inputTokens != null && c.inputTokens > 0) {
      latestTurnExactContext = c.inputTokens;
      latestTurnNativeInput = null;
    } else if (c.executor === 'native' && c.inputTokens != null && c.inputTokens > 0) {
      latestTurnNativeInput = c.inputTokens;
    }
  }

  const status = automatic?.runId && run?.id && automatic.runId !== run.id ? null : automatic;
  const corrected = status?.contextTelemetry?.matchedReceipts ? status :
    run?.contextTelemetry?.matchedReceipts ? run.automaticDelivery : null;
  const runUsage = corrected?.usage ?? status?.usage ?? run?.automaticDelivery?.usage ?? null;
  const runTelemetry = corrected?.contextTelemetry ?? status?.contextTelemetry ?? run?.contextTelemetry ?? null;
  const runSummaryGov = runTelemetry?.requestPeaks ? null : run?.deliverySummary?.governance ?? null;

  // Reconcile usage & contextTelemetry from the same run without double-counting.
  const runInput = Math.max(
    runUsage?.inputTokens ?? 0,
    runTelemetry?.totalActualInputTokens ?? 0,
    runSummaryGov?.inputTokens ?? 0,
  );
  const runOutput = Math.max(runUsage?.outputTokens ?? 0, runSummaryGov?.outputTokens ?? 0);
  const runHasCache =
    runUsage?.cachedInputTokens != null ||
    runTelemetry?.totalCachedInputTokens != null ||
    runSummaryGov?.cachedInputTokens != null;
  const runCached = Math.max(
    runUsage?.cachedInputTokens ?? 0,
    runTelemetry?.totalCachedInputTokens ?? 0,
    runSummaryGov?.cachedInputTokens ?? 0,
  );
  const runCalls = Math.max(
    runUsage?.calls ?? 0,
    (runTelemetry as { callCount?: number } | null)?.callCount ?? 0,
    runTelemetry?.totalCalls ?? 0,
    runSummaryGov?.llmCalls ?? 0,
  );

  // Peak single-call context recorded by the workflow engine for this project run.
  const hasNative = Boolean(runUsage?.nativeTurns);
  const runPeakCall = hasNative && !runTelemetry?.requestPeaks ? runUsage?.peakContextTokens ?? 0 : Math.max(
    runTelemetry?.peakCallTokens ?? 0,
    runSummaryGov?.peakCallTokens ?? 0,
  );
  const runStagePeak = (runUsage?.byStage ?? []).reduce((best, st) => {
    const stageIn = st.inputTokens ?? 0;
    const stageCalls = Math.max(1, st.calls ?? 1);
    if (stageIn <= 0) return best;
    return Math.max(best, Math.round(stageIn / stageCalls));
  }, 0);
  const runAvgCall = runInput > 0 && runCalls > 0 ? Math.round(runInput / runCalls) : 0;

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

  const telemetryCacheRatio =
    typeof runTelemetry?.cacheHitRatio === 'number'
      ? Math.round(runTelemetry.cacheHitRatio * 1000) / 10
      : typeof runSummaryGov?.cacheHitRatio === 'number'
        ? Math.round(runSummaryGov.cacheHitRatio * 1000) / 10
        : null;

  const cacheHitPct =
    hasCacheData && totalInput > 0
      ? Math.min(100, Math.round((totalCached / Math.max(totalInput, totalCached)) * 1000) / 10)
      : telemetryCacheRatio ?? snapshot?.sessionTotals.cacheHitRate ?? null;

  const estimated = snapshot?.totalEstimatedTokens ?? 0;
  const contextWindow = reportedContextWindow ?? snapshot?.contextWindow ?? null;

  // Resolve real active / peak single-call context occupancy instead of falling back to static 1% supervisor estimate.
  let activeContext = 0;
  let activeContextLabel = '待发送预估上下文';
  let isNativeCumulativeFallback = false;

  const bestRunContext = runPeakCall || (hasNative || runTelemetry?.requestPeaks ? 0 : runStagePeak || runAvgCall);

  if (bestRunContext > 0 && (latestTurnExactContext === null || bestRunContext >= latestTurnExactContext)) {
    activeContext = bestRunContext;
    activeContextLabel =
      runPeakCall > 0 ? '已记录的单次输入峰值' : runStagePeak > 0 ? '本轮阶段单次均值上下文' : '本轮运行单次均值上下文';
  } else if (latestTurnExactContext !== null) {
    activeContext = latestTurnExactContext;
    activeContextLabel = '最近单次请求上下文';
  } else if (latestTurnNativeInput !== null && !hasNative && (!contextWindow || latestTurnNativeInput <= contextWindow)) {
    activeContext = contextWindow ? Math.min(latestTurnNativeInput, contextWindow) : latestTurnNativeInput;
    activeContextLabel = '最近原生回合累计输入';
    isNativeCumulativeFallback = true;
  } else if (snapshot?.lastUsage?.inputTokens != null && snapshot.lastUsage.inputTokens > 0) {
    activeContext = snapshot.lastUsage.inputTokens;
    activeContextLabel = '最近对话实测上下文';
  } else {
    activeContext = estimated;
    activeContextLabel = '待发送预估上下文';
  }

  const ctxPctRaw = contextWindow && contextWindow > 0 ? (activeContext / contextWindow) * 100 : null;
  const ctxPct =
    ctxPctRaw !== null
      ? Math.min(100, activeContext > 0 && ctxPctRaw < 1 ? Math.round(ctxPctRaw * 10) / 10 : Math.round(ctxPctRaw))
      : null;

  const bars: BarEntry[] = [];
  if (runUsage?.byStage?.length) {
    for (const st of runUsage.byStage) {
      if ((st.inputTokens ?? 0) > 0) {
        bars.push({
          id: 'stage-' + st.stage,
          label: st.label || st.stage,
          detail: st.peakContextTokens ? [
            st.calls + ' 轮', st.modelRequests ? (st.measuredTurns === st.calls ? '' : '已核对 ') + st.modelRequests + ' 次请求' : '',
            '单次峰值 ' + formatTokens(st.peakContextTokens),
            st.cachedInputTokens != null ? '未缓存 ' + formatTokens(Math.max(0,(st.inputTokens ?? 0)-st.cachedInputTokens)) : '',
          ].filter(Boolean).join(' · ') : undefined,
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
    coverage: runTelemetry?.matchedReceipts
      ? '历史回执已逐步核对 ' + runTelemetry.matchedReceipts + '/' + runCalls + '，其余保留原用量，不计入峰值。'
      : hasNative && !runTelemetry?.requestPeaks ? '旧记录为累计用量，缺少分步数据，未计入峰值。' : undefined,
    activeContextLabel,
    contextWindow,
    ctxPct,
    estimated,
    isNativeCumulativeFallback,
    bars: bars.slice(-8),
  };
}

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

  const telemetry = useMemo(
    () => {
      const metrics=computeContextTelemetry({snapshot,turns,run,automatic});
      return metrics.isNativeCumulativeFallback ? {...metrics,ctxPct:null,contextWindow:null} : metrics;
    },
    [turns, run, automatic, snapshot],
  );

  const tone =
    telemetry.ctxPct === null || telemetry.isNativeCumulativeFallback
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

  const pillTooltip = `${telemetry.activeContextLabel}：${formatTokens(telemetry.activeContext)}${
    telemetry.contextWindow ? ' / ' + formatWindowK(telemetry.contextWindow) : ''
  }${telemetry.totalInput > 0 ? ' · 本项目累计输入 ' + formatTokens(telemetry.totalInput) : ''}`;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`ccTrigger tone-${tone}${open ? ' isOpen' : ''}`}
        title={pillTooltip}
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

        {telemetry.totalInput > 0 && telemetry.totalInput > telemetry.activeContext * 1.15 && (
          <>
            <span className="ccSep" aria-hidden="true" />
            <span className="ccInlineMetric">
              <span className="ccMiniLabel">累计</span>
              <span className="ccMiniVal mono">{formatTokens(telemetry.totalInput)}</span>
            </span>
          </>
        )}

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
              {/* Visual 1: Real Single-Call / Peak Context Window Occupancy */}
              <div className="ccCard">
                <div className="ccCardHead">
                  <span>{telemetry.activeContextLabel}</span>
                  <strong className="mono">
                    {formatTokens(telemetry.activeContext)}
                    {telemetry.contextWindow ? ` / ${formatWindowK(telemetry.contextWindow)}` : ' tok'}
                    {telemetry.ctxPct !== null ? ` (${telemetry.ctxPct}%)` : ''}
                  </strong>
                </div>
                <div className="ccStackedBar" aria-hidden="true">
                  {composition.length > 0 && telemetry.totalCalls === 0 && telemetry.activeContext <= telemetry.estimated * 1.35 ? (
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
                        width: `${Math.max(telemetry.activeContext > 0 ? 2 : 0, telemetry.ctxPct ?? 0)}%`,
                        background:
                          tone === 'danger' ? 'var(--warn)' : tone === 'warn' ? 'var(--amber)' : 'var(--blue)',
                      }}
                    />
                  )}
                </div>
                {telemetry.coverage && <small className="ccHintNote">{telemetry.coverage}</small>}
                {telemetry.isNativeCumulativeFallback && (
                  <small className="ccHintNote">
                    原生 CLI 未提供单步峰值，累计输入不参与窗口占用计算。
                  </small>
                )}
                {telemetry.totalCalls === 0 && composition.length > 0 && (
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

              {/* Visual 2: Prompt Cache Hit Rate & Cumulative Run Spend */}
              <div className="ccCard">
                <div className="ccCardHead">
                  <span className="ccTitleIcon">
                    <Database />
                    缓存命中率与累计消耗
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
                        <span>
                          <i className="dotHit" />
                          缓存命中输入
                        </span>
                        <strong className="mono">
                          {telemetry.hasCacheData ? formatTokens(telemetry.totalCached) : '未回报'}
                        </strong>
                      </div>
                      <div>
                        <span>
                          <i className="dotMiss" />
                          新输入计算
                        </span>
                        <strong className="mono">
                          {telemetry.totalInput > 0 ? formatTokens(uncachedInput) : '—'}
                        </strong>
                      </div>
                      <div>
                        <span>
                          <i className="dotOut" />
                          累计输入 / 输出
                        </span>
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
                    <span>阶段累计与近期对话输入</span>
                    <small>青色为缓存复用</small>
                  </div>
                  <div className="ccSparkList">
                    {telemetry.bars.map((b) => {
                      const totalW = Math.max(6, Math.round((b.input / maxBarInput) * 100));
                      const hitPct = b.input > 0 ? Math.min(100, Math.round((b.cached / b.input) * 100)) : 0;
                      return (
                        <div key={b.id} className="ccSparkRow" title={b.detail}>
                          <span className="ccSparkLabel" title={b.label}>
                            {b.label}
                          </span>
                          <div className="ccSparkTrack">
                            <div className="ccSparkTotal" style={{ width: `${totalW}%` }}>
                              <div className="ccSparkHit" style={{ width: `${hitPct}%` }} />
                            </div>
                          </div>
                          <span className="ccSparkVal mono">
                            {formatTokens(b.input)}
                            {hitPct > 0 ? ` · ${hitPct}%` : ''}
                          </span>
                          {b.detail && <small style={{gridColumn:'1 / -1',color:'var(--ink-soft)',fontSize:11}}>{b.detail}</small>}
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

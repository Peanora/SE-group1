import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  BarChart3,
  CheckCircle2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { formatDuration, formatTime, studioApi } from './api';
import type { RunRecord, WorkbenchOpsResponse } from './types';
import './styles/collab-panels.css';

function formatTokensShort(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function ReworkProofStoryboard({ run }: { run: RunRecord | null }) {
  if (!run) return null;
  const ad = run.automaticDelivery;
  const traces = ad?.nodeTraces ?? run.nodeTraces ?? {};
  const attempts = ad?.attempts ?? [];
  const apiSuite = traces.api_test?.testSuite;
  const e2eSuite = traces.e2e_test?.testSuite;
  const reviewSeats = traces.review?.reviewSeats;
  const passedAll = Boolean(ad?.downloadReady || ad?.downloadAvailable || run.mergedBranchInfo?.merged);
  const hadRework = attempts.length > 1 || (run.autoReworkCount ?? 0) > 0;

  return (
    <section className="cb-card" data-testid="rework-proof-storyboard">
      <div className="cb-section-head">
        <strong>验收与缺陷拦截证据链（当前运行 {run.id.slice(0, 8)}）</strong>
        <span className={`cb-state-pill ${passedAll ? 'is-passed' : 'is-warn'}`}>
          {passedAll ? '独立验收通过并允许放行' : '尚未满足最终放行门禁'}
        </span>
      </div>
      <div className="cb-storyboard">
        <div className={`cb-story-step ${apiSuite?.failed ? 'is-fail' : apiSuite ? 'is-pass' : ''}`}>
          <span className="cb-mono">01 · 接口实测拦截</span>
          <strong>{apiSuite ? `${apiSuite.passed} 通过 / ${apiSuite.failed} 失败` : '未执行或待记录'}</strong>
          <small>独立 HTTP + SQLite 重启持久化验证</small>
        </div>
        <div className={`cb-story-step ${e2eSuite?.failed ? 'is-fail' : e2eSuite ? 'is-pass' : ''}`}>
          <span className="cb-mono">02 · 桌面浏览器实测</span>
          <strong>{e2eSuite ? `${e2eSuite.passed} 通过 / ${e2eSuite.failed} 失败` : '未执行或非 Web 项目'}</strong>
          <small>真实 Edge 1280×800 串行首错停止</small>
        </div>
        <div className={`cb-story-step ${hadRework ? '' : 'is-pass'}`}>
          <span className="cb-mono">03 · 定向返工与修复</span>
          <strong>{hadRework ? `触发 ${Math.max(attempts.length - 1, run.autoReworkCount ?? 0)} 轮返工` : '首轮未触发返工'}</strong>
          <small>保留失败快照与修复前后对照证据</small>
        </div>
        <div className={`cb-story-step ${reviewSeats?.openBlockingIssues ? 'is-fail' : passedAll ? 'is-pass' : ''}`}>
          <span className="cb-mono">04 · 独立审查与解包复验</span>
          <strong>{passedAll ? 'SHA-256 与冷启动通过' : (reviewSeats ? `阻塞缺陷 ${reviewSeats.openBlockingIssues} 项` : '等待复验')}</strong>
          <small>封包后在干净目录重新冷启动并复跑冻结脚本</small>
        </div>
      </div>
    </section>
  );
}

export function OpsDashboardView({
  currentRun,
  onOpenProjectRun,
}: {
  currentRun: RunRecord | null;
  onOpenProjectRun?: (projectId: string, runId: string) => void;
}) {
  const [data, setData] = useState<WorkbenchOpsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      setData(await studioApi.getWorkbenchOps());
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载工程运营指标失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const s = data?.summary;
  const absGate = data?.gates.absolute;
  const regGate = data?.gates.regression;

  return (
    <div className="cb-ops" data-testid="ops-dashboard-view">
      <header className="cb-section-head">
        <div className="cb-matrix-title">
          <BarChart3 size={16} />
          <h3>跨运行工程运营仪表盘</h3>
          {data && <span className="cb-pill">覆盖 {s?.totalProjects ?? 0} 个项目 · {s?.totalRuns ?? 0} 次运行</span>}
        </div>
        <button type="button" className="cb-btn" onClick={() => void load()}>
          <RefreshCw size={13} /> 刷新统计
        </button>
      </header>

      {error && <div className="cb-alert is-fail"><AlertTriangle size={14} /> {error}</div>}

      {/* Honest Dual-Gate Separation: Absolute Usability Bar vs Regression Delta */}
      {absGate && regGate && (
        <div className="cb-dual-gates" data-testid="ops-dual-gates">
          <div className={`cb-gate-card is-${absGate.status}`}>
            <div className="cb-card-top">
              <strong>
                {absGate.status === 'healthy' ? <ShieldCheck size={14} style={{ verticalAlign: '-2px', marginRight: 5 }} /> : <ShieldAlert size={14} style={{ verticalAlign: '-2px', marginRight: 5 }} />}
                绝对可用性门禁（目标 ≥ {absGate.targetPct}%）
              </strong>
              <span className={`cb-state-pill ${absGate.status === 'healthy' ? 'is-passed' : absGate.status === 'below_bar' ? 'is-failed' : 'is-warn'}`}>
                {absGate.status === 'healthy' ? '达到可用标准' : absGate.status === 'below_bar' ? '低于可用基线' : absGate.status === 'warning' ? '需提升稳定性' : '暂无已结束运行'}
              </span>
            </div>
            <p className="cb-card-detail">
              当前真实交付通过率：{absGate.actualPct != null ? `${absGate.actualPct}%` : '暂无数据'}。
              即使相对上一批没有退化，低于目标线仍明确标红，避免把低通过率误报为“巡检通过”。
            </p>
          </div>

          <div className={`cb-gate-card is-${regGate.status}`}>
            <div className="cb-card-top">
              <strong>
                {regGate.status === 'regressed' ? <TrendingDown size={14} style={{ verticalAlign: '-2px', marginRight: 5 }} /> : <TrendingUp size={14} style={{ verticalAlign: '-2px', marginRight: 5 }} />}
                相对退化检测（最近 5 次 vs 前 5 次）
              </strong>
              <span className={`cb-state-pill ${regGate.status === 'regressed' ? 'is-failed' : regGate.status === 'stable' ? 'is-passed' : ''}`}>
                {regGate.deltaPct != null ? `${regGate.deltaPct >= 0 ? '+' : ''}${regGate.deltaPct}%` : '样本不足'}
              </span>
            </div>
            <p className="cb-card-detail">
              {regGate.recentPct != null && regGate.baselinePct != null
                ? `近 5 次交付率 ${regGate.recentPct}% · 此前 5 次基线 ${regGate.baselinePct}%`
                : '累计超过 5 次运行后自动计算版本间退化斜率。'}
            </p>
          </div>
        </div>
      )}

      {loading && !s ? (
        <p className="cb-mono">正在聚合所有项目运行台账…</p>
      ) : s && (
        <>
          <div className="cb-kpi-grid">
            <div className="cb-kpi-card">
              <span>总交付成功率</span>
              <strong>{s.deliveryRatePct != null ? `${s.deliveryRatePct}%` : '—'}</strong>
              <small>{s.deliveredRuns} 通过 / {s.completedRuns + s.failedRuns} 已结束</small>
            </div>
            <div className="cb-kpi-card">
              <span>无人干预交付率</span>
              <strong>{s.unattendedRatePct != null ? `${s.unattendedRatePct}%` : '—'}</strong>
              <small>{s.unattendedDeliveredRuns} 次零审批/零人工恢复完成</small>
            </div>
            <div className="cb-kpi-card">
              <span>自动返工恢复率</span>
              <strong>{s.autoReworkSuccessPct != null ? `${s.autoReworkSuccessPct}%` : '—'}</strong>
              <small>{s.autoReworkRecovered}/{s.reworkedRuns} 返工后通过</small>
            </div>
            <div className="cb-kpi-card">
              <span>平均交付耗时</span>
              <strong>{formatDuration(s.avgDurationMs)}</strong>
              <small>累计人工介入 {s.humanInterventions} 次</small>
            </div>
            <div className="cb-kpi-card">
              <span>Prompt 缓存命中</span>
              <strong>{s.cacheHitPct != null ? `${s.cacheHitPct}%` : '—'}</strong>
              <small>缓存 {formatTokensShort(s.cachedInputTokens)} / 输入 {formatTokensShort(s.knownInputTokens)}</small>
            </div>
            <div className="cb-kpi-card">
              <span>累计调用与未知用量</span>
              <strong>{s.totalCalls} 次</strong>
              <small>输出 {formatTokensShort(s.knownOutputTokens)} · 未知用量 {s.unknownUsageCalls} 次</small>
            </div>
          </div>

          <ReworkProofStoryboard run={currentRun} />

          <section className="cb-card">
            <strong>近期跨项目运行流水（最新 20 条）</strong>
            {data.recentRuns.length === 0 ? (
              <p className="cb-card-detail">暂无运行记录。</p>
            ) : (
              <div className="cb-table-wrap">
                <table className="cb-table">
                  <thead>
                    <tr>
                      <th>项目</th>
                      <th>状态</th>
                      <th>无人干预</th>
                      <th>返工轮次</th>
                      <th>耗时</th>
                      <th>调用数</th>
                      <th>发起时间</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {data.recentRuns.map(r => (
                      <tr key={`${r.projectId}:${r.runId}`}>
                        <td><strong>{r.projectName}</strong></td>
                        <td>
                          <span className={`cb-state-pill ${r.delivered ? 'is-passed' : r.status === 'failed' ? 'is-failed' : ''}`}>
                            {r.delivered && <CheckCircle2 size={11} />}
                            {r.status}
                          </span>
                        </td>
                        <td>{r.unattended ? '是' : '否'}</td>
                        <td className="mono">{r.reworkRounds}</td>
                        <td className="mono">{formatDuration(r.durationMs)}</td>
                        <td className="mono">{r.calls ?? '—'}</td>
                        <td className="mono">{formatTime(r.createdAt, true)}</td>
                        <td>
                          {onOpenProjectRun && (
                            <button type="button" className="cb-link-btn" onClick={() => onOpenProjectRun(r.projectId, r.runId)}>
                              查看 <ArrowUpRight size={12} />
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

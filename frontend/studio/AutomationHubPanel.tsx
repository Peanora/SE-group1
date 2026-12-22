import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  GitMerge,
  OctagonAlert,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { formatTime, studioApi } from './api';
import type { AutomationHubResponse, MergeQueueItem, RunRecord } from './types';
import './styles/collab-panels.css';

export function AutomationHubPanel({
  projectId,
  currentRun,
  onToast,
}: {
  projectId: string;
  currentRun: RunRecord | null;
  onToast?: (msg: string) => void;
}) {
  const [queue, setQueue] = useState<MergeQueueItem[]>([]);
  const [hub, setHub] = useState<AutomationHubResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [targetBranch, setTargetBranch] = useState('main');
  const [schedName, setSchedName] = useState('');
  const [schedIntervalMin, setSchedIntervalMin] = useState('60');
  const [schedAction, setSchedAction] = useState('nightly_regression');

  const load = useCallback(async () => {
    setError('');
    try {
      const [qRes, aRes] = await Promise.all([
        studioApi.listMergeQueue(projectId),
        studioApi.getAutomationHub(projectId),
      ]);
      setQueue(qRes.items || []);
      setHub(aRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载合并队列与自动化中枢失败');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggleKillSwitch = async () => {
    if (!hub || busy) return;
    setBusy(true);
    setError('');
    try {
      const next = !hub.policy.killSwitch;
      await studioApi.setAutomationKillSwitch(projectId, next);
      onToast?.(next ? '已拉下自动化急停开关（Kill-Switch），所有自动触发已阻断' : '已解除自动化急停开关');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换急停开关失败');
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePolicyEnabled = async () => {
    if (!hub || busy) return;
    setBusy(true);
    setError('');
    try {
      await studioApi.updateAutomationPolicy(projectId, { ...hub.policy, enabled: !hub.policy.enabled });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新自动化策略失败');
    } finally {
      setBusy(false);
    }
  };

  const handleEnqueueCurrent = async () => {
    if (!currentRun || busy) return;
    setBusy(true);
    setError('');
    try {
      await studioApi.enqueueMergeQueue(projectId, { runId: currentRun.id, targetBranch: targetBranch.trim() || 'main' });
      onToast?.(`已将当前运行 ${currentRun.id.slice(0, 8)} 加入合并队列`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '入队失败（仅通过独立验收且满足发布门禁的候选允许入队）');
    } finally {
      setBusy(false);
    }
  };

  const handleCancelMerge = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await studioApi.cancelMergeQueueItem(projectId, id);
      onToast?.('已取消该合并队列项');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '取消合并项失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateSchedule = async () => {
    const intervalMin = Math.max(1, Number(schedIntervalMin) || 60);
    if (!schedName.trim() || !schedAction.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await studioApi.createAutomationSchedule(projectId, {
        name: schedName.trim(),
        intervalSec: intervalMin * 60,
        requestedAction: schedAction.trim(),
        enabled: true,
      });
      setSchedName('');
      onToast?.('已新增定时自动化任务');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建定时任务失败');
    } finally {
      setBusy(false);
    }
  };

  const killActive = Boolean(hub?.policy?.killSwitch);

  return (
    <div className="cb-auto-hub" data-testid="automation-hub-panel">
      <header className="cb-section-head">
        <div className="cb-matrix-title">
          <GitMerge size={16} />
          <h3>合并队列与自动化中枢（L5）</h3>
          <span className="cb-pill">队列 {queue.length}</span>
          <span className="cb-pill">定时任务 {hub?.schedules?.length ?? 0}</span>
        </div>
        <button type="button" className="cb-btn" disabled={busy} onClick={() => void load()}>
          <RefreshCw size={13} /> 刷新
        </button>
      </header>

      {error && <div className="cb-alert is-fail"><AlertTriangle size={14} /> {error}</div>}

      {/* Global Kill-Switch Banner */}
      <section className={`cb-kill-banner${killActive ? ' is-active' : ''}`} data-testid="automation-kill-switch">
        <div>
          <strong>
            <OctagonAlert size={14} style={{ verticalAlign: '-2px', marginRight: 5 }} />
            全局自动化急停开关（Kill-Switch）：{killActive ? '已熔断拦截' : '正常待命'}
          </strong>
          <div className="cb-card-detail">
            开启急停后将立即阻断该项目的所有 GitHub Webhook 自动派单与定时任务触发；不影响手动审批与离线查看。
          </div>
        </div>
        <div className="cb-card-actions">
          {hub && (
            <button type="button" className="cb-btn" disabled={busy} onClick={() => void handleTogglePolicyEnabled()}>
              <Play size={12} /> {hub.policy.enabled ? '停用自动触发' : '启用自动触发'}
            </button>
          )}
          <button
            type="button"
            className={`cb-btn ${killActive ? 'is-primary' : 'is-danger'}`}
            disabled={busy || !hub}
            onClick={() => void handleToggleKillSwitch()}
          >
            {killActive ? '解除急停开关' : '触发急停 Kill-Switch'}
          </button>
        </div>
      </section>

      {/* Merge Queue Section */}
      <section className="cb-card">
        <div className="cb-section-head">
          <strong>SQLite 持久合并队列（Fencing Token + 合并后独立回归 + CAS 防漂移）</strong>
          {currentRun && (
            <div className="cb-card-actions">
              <input
                type="text"
                value={targetBranch}
                onChange={e => setTargetBranch(e.target.value)}
                aria-label="目标分支"
                style={{ width: 96, padding: '4px 8px', borderRadius: 7, border: '1px solid var(--cb-border)', fontSize: 12 }}
              />
              <button type="button" className="cb-btn is-primary" disabled={busy} onClick={() => void handleEnqueueCurrent()}>
                <GitMerge size={12} /> 当前候选入队
              </button>
            </div>
          )}
        </div>

        {loading && !hub ? (
          <p className="cb-mono">读取中…</p>
        ) : queue.length === 0 ? (
          <p className="cb-card-detail">当前暂无排队或历史合并项。验收通过并满足发布门禁的运行可从右上角安全入队。</p>
        ) : (
          <div className="cb-table-wrap">
            <table className="cb-table">
              <thead>
                <tr>
                  <th>分支流向</th>
                  <th>候选提交</th>
                  <th>状态</th>
                  <th>更新时间</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {queue.map(item => (
                  <tr key={item.id}>
                    <td className="mono">{item.branchName || item.runId.slice(0, 8)} → {item.targetBranch}</td>
                    <td className="mono">{item.candidateCommitSha?.slice(0, 8) || '—'}</td>
                    <td>
                      <span className={`cb-state-pill ${item.status === 'merged' ? 'is-passed' : item.status === 'failed' || item.status === 'conflict' ? 'is-failed' : 'is-running'}`}>
                        {item.status}
                      </span>
                      {item.lastError && <div className="cb-mono">{item.lastError}</div>}
                    </td>
                    <td className="mono">{formatTime(item.updatedAt, true)}</td>
                    <td>
                      {['queued', 'running'].includes(item.status) ? (
                        <button type="button" className="cb-btn is-danger" disabled={busy} onClick={() => void handleCancelMerge(item.id)}>
                          <XCircle size={12} /> 取消
                        </button>
                      ) : (
                        <span className="cb-mono">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Schedules & Webhook Intents */}
      <div className="cb-dual-gates">
        <section className="cb-card">
          <div className="cb-section-head">
            <strong><CalendarClock size={14} style={{ verticalAlign: '-2px', marginRight: 5 }} />定时巡检与自动化计划</strong>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                type="text"
                placeholder="任务名（如：每日夜间回归）"
                value={schedName}
                onChange={e => setSchedName(e.target.value)}
                style={{ flex: 1, padding: '5px 8px', borderRadius: 7, border: '1px solid var(--cb-border)', fontSize: 12 }}
              />
              <input
                type="number"
                min={1}
                placeholder="间隔(分钟)"
                value={schedIntervalMin}
                onChange={e => setSchedIntervalMin(e.target.value)}
                className="mono"
                title="执行间隔（分钟）"
                style={{ width: 110, padding: '5px 8px', borderRadius: 7, border: '1px solid var(--cb-border)', fontSize: 12 }}
              />
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                type="text"
                placeholder="触发动作（如：nightly_regression / patrol_verify）"
                value={schedAction}
                onChange={e => setSchedAction(e.target.value)}
                style={{ flex: 1, padding: '5px 8px', borderRadius: 7, border: '1px solid var(--cb-border)', fontSize: 12 }}
              />
              <button
                type="button"
                className="cb-btn is-primary"
                disabled={busy || !schedName.trim() || !schedAction.trim()}
                onClick={() => void handleCreateSchedule()}
              >
                <Plus size={12} /> 新增
              </button>
            </div>
          </div>
          {(hub?.schedules ?? []).length === 0 ? (
            <p className="cb-card-detail">暂无定时自动化规则。</p>
          ) : (
            <ul className="cb-step-list">
              {(hub?.schedules ?? []).map(s => (
                <li key={s.id} className="is-done">
                  <ShieldCheck size={12} />
                  <span>
                    <strong>{s.name}</strong> · 每 <code className="mono">{Math.round((s.intervalSec || 3600) / 60)} 分钟</code> · <code className="mono">{s.requestedAction}</code>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="cb-card">
          <strong>GitHub Webhook 与自动化触发台账（{hub?.intents?.length ?? 0}）</strong>
          <p className="cb-card-detail">
            入口：<code>POST /api/projects/{projectId}/automation/webhooks/github</code>（原始字节流 HMAC-SHA256 验签 + <code>&lt;!-- taskflow-bot --&gt;</code> 防环）。
          </p>
          {(hub?.intents ?? []).length === 0 ? (
            <p className="cb-card-detail">尚未收到外部 Webhook 触发记录。</p>
          ) : (
            <ul className="cb-step-list">
              {(hub?.intents ?? []).slice(-8).reverse().map(intent => (
                <li key={intent.id}>
                  <span className="cb-tag">{intent.status}</span>
                  <span>{intent.source} · {intent.summary || intent.id} · {formatTime(intent.createdAt, true)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

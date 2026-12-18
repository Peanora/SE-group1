import { useEffect, useState } from 'react';
import { Brain, ChevronDown, ChevronRight, ShieldAlert, ShieldCheck } from 'lucide-react';
import { studioApi } from './api';
import type { ProjectMemoryEntry, RoleSessionRecord, RunRecord } from './types';

function levelTone(level?: string): string {
  if (level === 'L3_DOMAIN_ACCEPTANCE') return 'is-pass';
  if (level === 'L2_ENGINEERING') return 'is-warn';
  return 'is-idle';
}

export function UniversalDeliveryCard({ projectId, run }: { projectId: string; run: RunRecord }) {
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [entries, setEntries] = useState<ProjectMemoryEntry[]>([]);
  const [sessions, setSessions] = useState<RoleSessionRecord[]>([]);

  useEffect(() => {
    let cancelled = false;
    studioApi.getProjectMemory(projectId)
      .then(res => {
        if (cancelled) return;
        setEntries(res.entries || []);
        setSessions(res.sessions || []);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [projectId, run.id, run.status]);

  const vl = run.verificationLevel;
  const mcp = run.mcpVerification;
  const manifest = run.projectManifest;
  const hasMeta = Boolean(vl || mcp || manifest || run.topologyDecision || run.autoReworkCount || entries.length || sessions.length);
  if (!hasMeta) return null;

  return (
    <section className="st-card" data-testid="universal-delivery-card" style={{ marginTop: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {vl ? (
            <span className={`st-chip ${levelTone(vl.level)}`} data-testid="verification-level-badge">
              {vl.level === 'L3_DOMAIN_ACCEPTANCE' ? <ShieldCheck size={13} /> : <ShieldAlert size={13} />}
              {' '}{vl.level}
            </span>
          ) : null}
          {run.workflowGraph?.workflowPreset === 'single_dev_mvp' && (
            <span className="st-chip is-live">single_dev_mvp</span>
          )}
          {run.topologyDecision?.mode && (
            <span className="st-chip is-idle">拓扑：{run.topologyDecision.mode}</span>
          )}
          {Number(run.autoReworkCount || 0) > 0 && (
            <span className="st-chip is-warn">自动返工：{run.autoReworkCount} 轮</span>
          )}
          {mcp && !mcp.skipped && (
            <span className={`st-chip ${mcp.ok ? 'is-pass' : 'is-fail'}`}>
              MCP 验收：{mcp.passedCount}/{mcp.executed}
            </span>
          )}
        </div>
        <button
          type="button"
          className="st-btn st-btn-ghost st-btn-sm"
          onClick={() => setMemoryOpen(prev => !prev)}
        >
          <Brain size={13} />
          长期记忆（{entries.length}）· 会话（{sessions.length}）
          {memoryOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
      </div>

      {vl && (
        <div style={{ marginTop: 8, fontSize: 12, lineHeight: 1.55 }}>
          <div><strong>诚实验收结论：</strong>{vl.label}</div>
          {vl.verifiedScopes?.length > 0 && (
            <div><strong>已实测：</strong>{vl.verifiedScopes.join('；')}</div>
          )}
          {vl.unverifiedScopes?.length > 0 && (
            <div style={{ color: '#b45309' }}><strong>未验证范围：</strong>{vl.unverifiedScopes.join('；')}</div>
          )}
        </div>
      )}

      {manifest && (
        <div style={{ marginTop: 6, fontSize: 12, opacity: 0.85 }}>
          项目清单：<code>{manifest.archetype || 'generic-repo'}</code>
          {manifest.languages?.length ? <> · 语言 <code>{manifest.languages.join(', ')}</code></> : null}
          {manifest.commands?.e2e ? <> · E2E <code>{manifest.commands.e2e}</code></> : null}
        </div>
      )}

      {memoryOpen && (
        <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--st-border, rgba(148,163,184,0.22))', fontSize: 12 }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>结构化项目记忆（Layer 1）</div>
          {entries.length === 0 ? (
            <div style={{ opacity: 0.7 }}>暂无持久记忆条目。</div>
          ) : (
            <ul style={{ margin: '0 0 8px 16px', padding: 0 }}>
              {entries.slice(0, 10).map(item => (
                <li key={item.id} style={{ marginBottom: 3 }}>
                  <code>[{item.category}/{item.role}]</code> <strong>{item.title}</strong>：{item.content}
                </li>
              ))}
            </ul>
          )}
          <div style={{ fontWeight: 600, marginBottom: 4 }}>持久化原生岗位会话（Layer 2）</div>
          {sessions.length === 0 ? (
            <div style={{ opacity: 0.7 }}>暂无已保存的跨运行岗位会话句柄。</div>
          ) : (
            <ul style={{ margin: '0 0 0 16px', padding: 0 }}>
              {sessions.map(s => (
                <li key={`${s.projectId}:${s.role}`}>
                  <code>{s.role}</code> · {s.executor} / <code>{s.model || 'default'}</code> · 轮次 {s.turnCount} · 句柄 <code>{s.sessionId.slice(0, 12)}</code>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

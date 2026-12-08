import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderGit2,
  Lock,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { studioApi } from './api';
import type {
  GitRepoInspection,
  WorkflowGraphDraft,
  WorkflowNodeConfig,
  WorkflowRole,
  WorkflowValidationReport,
  WorkflowVersionRecord,
} from './types';

const ROLE_OPTIONS: { value: WorkflowRole; label: string }[] = [
  { value: 'product', label: '产品席 (product)' },
  { value: 'architect', label: '架构席 (architect)' },
  { value: 'spec', label: '规格师 (spec)' },
  { value: 'planning', label: 'PM 编排 (planning)' },
  { value: 'coding', label: '编码 Agent (coding)' },
  { value: 'testing', label: '独立测试 (testing)' },
  { value: 'review', label: '并行审查 (review)' },
];

const CORE_LOCKED_IDS = new Set(['intake', 'coding', 'release']);

export function WorkflowEditorPanel({
  projectId,
  onLaunchVersion,
  onToast,
}: {
  projectId: string;
  onLaunchVersion?: (version: WorkflowVersionRecord) => Promise<void>;
  onToast?: (msg: string) => void;
}) {
  const [draft, setDraft] = useState<WorkflowGraphDraft | null>(null);
  const [versions, setVersions] = useState<WorkflowVersionRecord[]>([]);
  const [validation, setValidation] = useState<WorkflowValidationReport | null>(null);
  const [affectedIds, setAffectedIds] = useState<string[]>([]);
  const [repoInfo, setRepoInfo] = useState<GitRepoInspection | null>(null);
  const [lockLabel, setLockLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const res = await studioApi.getWorkflowDraft(projectId);
      setDraft(res.draft);
      setVersions(res.versions || []);
      setValidation(res.validation);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载工作流草稿失败');
    } finally {
      setBusy(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const updateNode = (id: string, patch: Partial<WorkflowNodeConfig>) => {
    setDraft(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        nodes: prev.nodes.map(n => (n.id === id ? { ...n, ...patch } : n)),
      };
    });
  };

  const addCustomNode = () => {
    setDraft(prev => {
      if (!prev) return prev;
      const customIdx = prev.nodes.filter(n => n.id.startsWith('CUSTOM-')).length + 1;
      const newId = `CUSTOM-${String(customIdx).padStart(2, '0')}`;
      const nextNodes = [...prev.nodes];
      const releaseIdx = nextNodes.findIndex(n => n.id === 'release');
      const newNode: WorkflowNodeConfig = {
        id: newId,
        kind: 'human_gate',
        title: `自定义审查门禁 ${customIdx}`,
        enabled: true,
        assignedRole: 'review',
        requireHumanApproval: true,
        dependsOn: ['coding'],
        writePaths: [],
        maxRetries: 1,
      };
      if (releaseIdx >= 0) nextNodes.splice(releaseIdx, 0, newNode);
      else nextNodes.push(newNode);
      return { ...prev, nodes: nextNodes };
    });
  };

  const removeCustomNode = (id: string) => {
    setDraft(prev => {
      if (!prev || CORE_LOCKED_IDS.has(id)) return prev;
      return {
        ...prev,
        nodes: prev.nodes
          .filter(n => n.id !== id)
          .map(n => ({ ...n, dependsOn: n.dependsOn.filter(dep => dep !== id) })),
      };
    });
  };

  const handleInspectRepo = async () => {
    if (!draft?.targetRepoPath?.trim()) {
      setError('请先填写本地 Git 仓库绝对路径');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const { repo } = await studioApi.inspectGitRepo(draft.targetRepoPath.trim());
      setRepoInfo(repo);
      setDraft(prev => (prev ? { ...prev, targetRepoPath: repo.repoPath, sourceCommit: repo.sourceCommit } : prev));
      onToast?.(`已检测仓库：分支 ${repo.defaultBranch} · 提交 ${repo.sourceCommit.slice(0, 8)} · ${repo.existingPaths.length} 个跟踪文件`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Git 仓库检测失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAndValidate = async (changedNodeIds: string[] = []) => {
    if (!draft) return;
    setBusy(true);
    setError('');
    try {
      const res = await studioApi.saveWorkflowDraft(projectId, draft, changedNodeIds);
      setDraft(res.draft);
      setVersions(res.versions || []);
      setValidation(res.validation);
      setAffectedIds(res.impact?.affectedDownstreamIds || []);
      onToast?.(res.validation.valid ? '工作流草稿已保存，三层校验全部通过' : '草稿已保存，但存在阻断校验错误');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存草稿失败');
    } finally {
      setBusy(false);
    }
  };

  const handleLockVersion = async () => {
    if (!draft) return;
    setBusy(true);
    setError('');
    try {
      await studioApi.saveWorkflowDraft(projectId, draft);
      const { version } = await studioApi.lockWorkflowVersion(projectId, lockLabel.trim() || `定制流程 (${draft.executionMode})`);
      setLockLabel('');
      await load();
      onToast?.(`已锁定不可变工作流版本 ${version.versionTag}（SHA ${version.graphSha256.slice(0, 8)}）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '锁版失败');
    } finally {
      setBusy(false);
    }
  };

  if (!draft) {
    return (
      <div className="st-empty">
        <RefreshCw size={24} className="st-spin" />
        <p>正在加载可编辑工作流设计器…</p>
      </div>
    );
  }

  const affectedSet = new Set(affectedIds);
  const errorCount = validation?.issues.filter(i => i.level === 'error').length ?? 0;

  return (
    <div className="wf-editor-root" data-testid="workflow-editor-panel">
      <div className="wf-editor-header">
        <div>
          <h3>可编辑工作流设计器（支持修改流程 · 三层校验 · 锁版执行）</h3>
          <p>自由启停可选阶段、给任意节点加「人工审批门禁」、修改依赖与写路径，校验无误后锁定不可变版本并直接按新流程执行。</p>
        </div>
        <div className="wf-editor-actions">
          <button type="button" className="st-btn st-btn-ghost st-btn-sm" onClick={addCustomNode} disabled={busy}>
            <Plus size={13} /> 新增门禁/任务节点
          </button>
          <button type="button" className="st-btn st-btn-ghost st-btn-sm" data-testid="wf-validate-btn" onClick={() => void handleSaveAndValidate()} disabled={busy}>
            <CheckCircle2 size={13} /> 保存并三层校验
          </button>
          <button type="button" className="st-btn st-btn-primary st-btn-sm" data-testid="wf-lock-btn" onClick={() => void handleLockVersion()} disabled={busy || errorCount > 0}>
            <Lock size={13} /> 锁定不可变版本
          </button>
        </div>
      </div>

      {error && <div className="st-error-bar"><span>{error}</span></div>}

      {/* Execution Mode + Brownfield Local Git Repo Inspector */}
      <div className="wf-mode-bar">
        <label className="wf-mode-field">
          <span>研发模式</span>
          <select
            data-testid="wf-execution-mode"
            value={draft.executionMode}
            onChange={e => {
              const mode = e.target.value === 'brownfield' ? 'brownfield' : 'greenfield';
              setDraft(prev => {
                if (!prev) return prev;
                return {
                  ...prev,
                  executionMode: mode,
                  nodes: prev.nodes.map(n => (n.id === 'e2e_test' ? { ...n, enabled: mode === 'greenfield' } : n)),
                };
              });
            }}
          >
            <option value="greenfield">0→1 全栈 Web 新建（绿地模式 · 含真 Edge E2E 与 ZIP 复验）</option>
            <option value="brownfield">1→N 本地已有 Git 仓库增量改造（隔离 Git Worktree · 零污染宿主分支）</option>
          </select>
        </label>

        <label className="wf-mode-field">
          <span>全局返工轮次上限</span>
          <input
            type="number"
            min={1}
            max={5}
            value={draft.maxReworkRounds}
            onChange={e => setDraft(prev => (prev ? { ...prev, maxReworkRounds: Number(e.target.value) || 3 } : prev))}
          />
        </label>

        <label className="wf-mode-field">
          <span>锁版备注（可选）</span>
          <input
            type="text"
            placeholder="例如：增加设计评审人工门禁"
            value={lockLabel}
            onChange={e => setLockLabel(e.target.value)}
          />
        </label>
      </div>

      {draft.executionMode === 'brownfield' && (
        <div className="wf-repo-box" data-testid="wf-brownfield-box">
          <div className="wf-repo-row">
            <FolderGit2 size={15} />
            <input
              type="text"
              data-testid="wf-repo-path-input"
              placeholder="输入本地 Git 仓库根目录绝对路径，例如 E:\my-node-project"
              value={draft.targetRepoPath || ''}
              onChange={e => setDraft(prev => (prev ? { ...prev, targetRepoPath: e.target.value } : prev))}
            />
            <button type="button" className="st-btn st-btn-sm st-btn-ghost" data-testid="wf-inspect-repo-btn" onClick={() => void handleInspectRepo()} disabled={busy}>
              检测仓库提交与测试
            </button>
          </div>
          {repoInfo && (
            <div className="wf-repo-meta">
              <span>分支 <code>{repoInfo.defaultBranch}</code></span>
              <span>基线 HEAD <code>{repoInfo.sourceCommit.slice(0, 10)}</code></span>
              <span>跟踪文件 <strong>{repoInfo.existingPaths.length}</strong></span>
              <span>测试命令 <code>{repoInfo.testCommands.map(t => t.command).join(', ') || 'npm test'}</code></span>
            </div>
          )}
        </div>
      )}

      {/* 3-Level Validation Diagnostics + Change Impact */}
      {validation && (
        <div className={`wf-validation-box ${validation.valid ? 'is-valid' : 'is-invalid'}`} data-testid="wf-validation-box">
          <div className="wf-val-head">
            {validation.valid ? <CheckCircle2 size={15} /> : <ShieldAlert size={15} />}
            <strong>
              {validation.valid
                ? '三层静态校验通过（结构无环 / 契约完整 / 并行写路径无冲突）'
                : `校验发现 ${errorCount} 项阻断错误（必须修复后才允许锁版执行）`}
            </strong>
            {affectedIds.length > 0 && (
              <span className="wf-impact-badge">变更影响波及下游：{affectedIds.join(' → ')}</span>
            )}
          </div>
          {validation.issues.length > 0 && (
            <ul className="wf-val-list">
              {validation.issues.map(issue => (
                <li key={issue.id} className={`is-${issue.level}`}>
                  <AlertTriangle size={12} />
                  <span>
                    <code>[{issue.layer.toUpperCase()}]</code> {issue.message}（建议：{issue.suggestion}）
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Editable Node Table */}
      <div className="wf-nodes-table-wrap">
        <table className="wf-nodes-table">
          <thead>
            <tr>
              <th>启用</th>
              <th>节点 ID 与名称</th>
              <th>负责角色</th>
              <th>前置依赖 (dependsOn)</th>
              <th>写入路径范围 (writePaths)</th>
              <th>人工审批门禁</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {draft.nodes.map(node => {
              const isCore = CORE_LOCKED_IDS.has(node.id);
              const isImpacted = affectedSet.has(node.id);
              return (
                <tr key={node.id} className={`${!node.enabled ? 'is-disabled' : ''} ${isImpacted ? 'is-impacted' : ''}`}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`启用 ${node.id}`}
                      checked={node.enabled}
                      disabled={isCore}
                      onChange={e => updateNode(node.id, { enabled: e.target.checked })}
                    />
                  </td>
                  <td>
                    <div className="wf-node-id-cell">
                      <code>{node.id}</code>
                      {isImpacted && <span className="wf-impact-pill">受影响</span>}
                    </div>
                    <input
                      type="text"
                      className="wf-inline-input"
                      value={node.title}
                      onChange={e => updateNode(node.id, { title: e.target.value })}
                    />
                  </td>
                  <td>
                    <select
                      className="wf-inline-select"
                      value={node.assignedRole}
                      onChange={e => updateNode(node.id, { assignedRole: e.target.value as WorkflowRole })}
                    >
                      {ROLE_OPTIONS.map(opt => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <input
                      type="text"
                      className="wf-inline-input"
                      placeholder="逗号分隔，如 spec, planning"
                      value={node.dependsOn.join(', ')}
                      onChange={e => updateNode(node.id, {
                        dependsOn: e.target.value.split(/[,，\s]+/u).map(s => s.trim()).filter(Boolean),
                      })}
                    />
                  </td>
                  <td>
                    <input
                      type="text"
                      className="wf-inline-input"
                      placeholder="如 src/, tests/"
                      value={(node.writePaths || []).join(', ')}
                      onChange={e => updateNode(node.id, {
                        writePaths: e.target.value.split(/[,，\s]+/u).map(s => s.trim()).filter(Boolean),
                      })}
                    />
                  </td>
                  <td style={{ textAlign: 'center' }}>
                    <input
                      type="checkbox"
                      aria-label={`人工门禁 ${node.id}`}
                      checked={node.requireHumanApproval}
                      onChange={e => updateNode(node.id, { requireHumanApproval: e.target.checked })}
                    />
                  </td>
                  <td>
                    {!isCore ? (
                      <button
                        type="button"
                        className="st-icon-btn"
                        title="删除节点"
                        onClick={() => removeCustomNode(node.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    ) : (
                      <span className="st-mono-muted">核心</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Immutable Locked Workflow Versions */}
      <div className="wf-versions-bar" data-testid="wf-versions-list">
        <h4>已锁定不可变工作流版本（{versions.length}）</h4>
        {versions.length === 0 ? (
          <p className="st-mono-muted">尚未锁定版本；点击上方「锁定不可变版本」生成 v1.0 快照后可直接按新流程运行。</p>
        ) : (
          <div className="wf-version-chips">
            {versions.map(v => (
              <div key={v.id} className="wf-version-card">
                <div>
                  <strong>{v.versionTag}</strong> · {v.label}
                  <div className="st-mono-muted">
                    {v.graph.executionMode} · SHA <code>{v.graphSha256.slice(0, 10)}</code> · {v.graph.nodes.filter(n => n.enabled).length}/{v.graph.nodes.length} 节点启用
                  </div>
                </div>
                {onLaunchVersion && (
                  <button
                    type="button"
                    className="st-btn st-btn-primary st-btn-sm"
                    data-testid={`wf-launch-${v.versionTag}`}
                    disabled={busy}
                    onClick={() => void onLaunchVersion(v)}
                  >
                    <Play size={12} /> 按此版本启动
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

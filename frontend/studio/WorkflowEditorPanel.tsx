import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderGit2,
  GitBranch,
  Lock,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Table2,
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
  { value: 'review', label: '独立代码审查 (review)' },
];

const CORE_LOCKED_IDS = new Set(['intake', 'coding', 'release']);

interface EditorFlowNodeData extends Record<string, unknown> {
  node: WorkflowNodeConfig;
  isCore: boolean;
  isSelected: boolean;
  isImpacted: boolean;
  hasError: boolean;
}

function WorkflowFlowNode({ data }: NodeProps<Node<EditorFlowNodeData>>) {
  const { node, isCore, isSelected, isImpacted, hasError } = data;
  const cls = [
    'wf-rf-node',
    !node.enabled ? 'is-disabled' : '',
    isSelected ? 'is-selected' : '',
    isImpacted ? 'is-impacted' : '',
    hasError ? 'is-error' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={cls} data-testid={`wf-canvas-node-${node.id}`}>
      <Handle type="target" position={Position.Left} className="wf-rf-handle" />
      <div className="wf-rf-top">
        <code>{node.id}</code>
        <div className="wf-rf-badges">
          {isCore && <span className="wf-rf-pill">核心</span>}
          {!node.enabled && <span className="wf-rf-pill is-muted">已跳过</span>}
          {node.requireHumanApproval && <span className="wf-rf-pill is-gate">人工门禁</span>}
          {isImpacted && <span className="wf-rf-pill is-impact">受影响</span>}
        </div>
      </div>
      <div className="wf-rf-title">{node.title || node.id}</div>
      <div className="wf-rf-meta">
        <span>角色：{node.assignedRole}</span>
        {node.writePaths?.length ? <span>写：{node.writePaths.join(', ')}</span> : null}
      </div>
      <Handle type="source" position={Position.Right} className="wf-rf-handle" />
    </div>
  );
}

const EDITOR_NODE_TYPES = { wfNode: WorkflowFlowNode };

function computeDefaultPositions(
  nodes: WorkflowNodeConfig[],
  layers: string[][] | undefined,
): Record<string, { x: number; y: number }> {
  const map: Record<string, { x: number; y: number }> = {};
  const layerList = Array.isArray(layers) && layers.length
    ? layers
    : nodes.map(n => [n.id]);
  const placed = new Set<string>();
  layerList.forEach((layerIds, colIdx) => {
    layerIds.forEach((id, rowIdx) => {
      map[id] = { x: colIdx * 235 + 24, y: rowIdx * 124 + 28 };
      placed.add(id);
    });
  });
  let fallbackCol = layerList.length;
  for (const n of nodes) {
    if (!placed.has(n.id)) {
      map[n.id] = { x: fallbackCol * 235 + 24, y: 28 };
      fallbackCol += 1;
    }
  }
  return map;
}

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
  const [editorMode, setEditorMode] = useState<'canvas' | 'table'>('canvas');
  const [selectedNodeId, setSelectedNodeId] = useState<string>('meeting');
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({});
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
      setPositions(computeDefaultPositions(res.draft.nodes, res.validation?.layers));
      if (res.draft.nodes.length && !res.draft.nodes.some(n => n.id === selectedNodeId)) {
        setSelectedNodeId(res.draft.nodes[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载工作流草稿失败');
    } finally {
      setBusy(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const updateNode = useCallback((id: string, patch: Partial<WorkflowNodeConfig>) => {
    setDraft(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        nodes: prev.nodes.map(n => (n.id === id ? { ...n, ...patch } : n)),
      };
    });
  }, []);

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
      setPositions(pos => ({
        ...pos,
        [newId]: { x: (pos.coding?.x ?? 900) + 180, y: (pos.coding?.y ?? 28) + 135 },
      }));
      setSelectedNodeId(newId);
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
    if (selectedNodeId === id) setSelectedNodeId('intake');
  };

  const handleConnect = useCallback(
    (conn: Connection) => {
      if (!conn.source || !conn.target || conn.source === conn.target) return;
      setDraft(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          nodes: prev.nodes.map(n => {
            if (n.id !== conn.target) return n;
            if (n.dependsOn.includes(conn.source!)) return n;
            return { ...n, dependsOn: [...n.dependsOn, conn.source!] };
          }),
        };
      });
      onToast?.(`已新增依赖连线：${conn.source} → ${conn.target}（请点击「保存并三层校验」）`);
    },
    [onToast],
  );

  const handleEdgeClick = useCallback(
    (_evt: React.MouseEvent, edge: Edge) => {
      setDraft(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          nodes: prev.nodes.map(n =>
            n.id === edge.target ? { ...n, dependsOn: n.dependsOn.filter(d => d !== edge.source) } : n,
          ),
        };
      });
      onToast?.(`已移除依赖连线：${edge.source} → ${edge.target}`);
    },
    [onToast],
  );

  const handleNodeDragStop = useCallback((_evt: unknown, node: Node<EditorFlowNodeData>) => {
    setPositions(prev => ({ ...prev, [node.id]: node.position }));
  }, []);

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
      onToast?.(`已检测仓库（${repo.techStack || 'git'}）：分支 ${repo.defaultBranch} · 提交 ${repo.sourceCommit.slice(0, 8)} · ${repo.existingPaths.length} 个文件`);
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

  const affectedSet = useMemo(() => new Set(affectedIds), [affectedIds]);
  const errorNodeSet = useMemo(
    () => new Set((validation?.issues || []).filter(i => i.level === 'error' && i.nodeId).map(i => i.nodeId!)),
    [validation],
  );

  const flowNodes = useMemo<Node<EditorFlowNodeData>[]>(() => {
    if (!draft) return [];
    const fallback = computeDefaultPositions(draft.nodes, validation?.layers);
    return draft.nodes.map(n => ({
      id: n.id,
      type: 'wfNode',
      position: positions[n.id] || fallback[n.id] || { x: 24, y: 24 },
      data: {
        node: n,
        isCore: CORE_LOCKED_IDS.has(n.id),
        isSelected: selectedNodeId === n.id,
        isImpacted: affectedSet.has(n.id),
        hasError: errorNodeSet.has(n.id),
      },
    }));
  }, [draft, positions, validation?.layers, selectedNodeId, affectedSet, errorNodeSet]);

  const flowEdges = useMemo<Edge[]>(() => {
    if (!draft) return [];
    const nodeIds = new Set(draft.nodes.map(n => n.id));
    const list: Edge[] = [];
    for (const node of draft.nodes) {
      for (const dep of node.dependsOn || []) {
        if (!nodeIds.has(dep)) continue;
        const impacted = affectedSet.has(node.id);
        list.push({
          id: `${dep}->${node.id}`,
          source: dep,
          target: node.id,
          animated: impacted,
          style: {
            stroke: impacted ? '#7c3aed' : '#64748b',
            strokeWidth: impacted ? 2.2 : 1.6,
          },
          markerEnd: { type: MarkerType.ArrowClosed, color: impacted ? '#7c3aed' : '#64748b' },
        });
      }
    }
    return list;
  }, [draft, affectedSet]);

  if (!draft) {
    return (
      <div className="st-empty">
        <RefreshCw size={24} className="st-spin" />
        <p>正在加载可编辑工作流设计器…</p>
      </div>
    );
  }

  const errorCount = validation?.issues.filter(i => i.level === 'error').length ?? 0;
  const selectedNode = draft.nodes.find(n => n.id === selectedNodeId) ?? draft.nodes[0] ?? null;

  return (
    <div className="wf-editor-root" data-testid="workflow-editor-panel">
      <div className="wf-editor-header">
        <div>
          <h3>可编辑工作流设计器（React Flow 拖拽连线 · 三层校验 · 锁版执行）</h3>
          <p>在画布拖拽节点与连线（或切换表格模式），自由启停可选阶段、配置人工审批门禁与写路径，校验无误后锁定不可变版本执行。</p>
        </div>
        <div className="wf-editor-actions">
          <div className="st-segmented st-segmented-sm" role="tablist" aria-label="编辑模式切换">
            <button
              type="button"
              role="tab"
              aria-selected={editorMode === 'canvas'}
              data-testid="wf-editor-view-canvas"
              onClick={() => setEditorMode('canvas')}
            >
              <GitBranch size={12} /> 画布拖拽编辑
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={editorMode === 'table'}
              data-testid="wf-editor-view-table"
              onClick={() => setEditorMode('table')}
            >
              <Table2 size={12} /> 表格编辑
            </button>
          </div>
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

      {/* Execution Mode + Cross-Critique + Brownfield Repo Inspector */}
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

        <label className="wf-mode-check">
          <input
            type="checkbox"
            data-testid="wf-cross-critique-toggle"
            checked={draft.enableCrossCritique !== false}
            onChange={e => setDraft(prev => (prev ? { ...prev, enableCrossCritique: e.target.checked } : prev))}
          />
          <span>开启第 2 轮三席交叉质疑（Cross-Critique）</span>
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
              {repoInfo.techStack && <span>技术栈 <code>{repoInfo.techStack}</code></span>}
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

      {/* Dual Mode: Interactive React Flow Graph Editor OR Table Editor */}
      {editorMode === 'canvas' ? (
        <div className="wf-canvas-shell" data-testid="wf-canvas-editor">
          <div className="wf-canvas-stage">
            <div className="wf-canvas-tip">
              拖拽右侧圆点连线添加前置依赖 · 点击连线可删除依赖 · 点击节点在右侧检查器编辑属性
            </div>
            <ReactFlow
              nodes={flowNodes}
              edges={flowEdges}
              nodeTypes={EDITOR_NODE_TYPES}
              onNodeDragStop={handleNodeDragStop}
              onConnect={handleConnect}
              onEdgeClick={handleEdgeClick}
              onNodeClick={(_e, node) => setSelectedNodeId(node.id)}
              fitView
              fitViewOptions={{ padding: 0.18 }}
              minZoom={0.45}
              maxZoom={1.4}
              proOptions={{ hideAttribution: true }}
            >
              <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="#cbd5e1" />
              <Controls showInteractive={false} />
            </ReactFlow>
          </div>

          {selectedNode && (
            <aside className="wf-node-inspector" data-testid="wf-canvas-inspector">
              <div className="wf-node-inspector-head">
                <div>
                  <code>{selectedNode.id}</code>
                  <h4>{selectedNode.title || selectedNode.id}</h4>
                </div>
                {!CORE_LOCKED_IDS.has(selectedNode.id) && (
                  <button
                    type="button"
                    className="st-icon-btn"
                    title="删除节点"
                    onClick={() => removeCustomNode(selectedNode.id)}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </div>

              <label className="wf-insp-field">
                <span>节点名称</span>
                <input
                  type="text"
                  value={selectedNode.title}
                  onChange={e => updateNode(selectedNode.id, { title: e.target.value })}
                />
              </label>

              <label className="wf-insp-field">
                <span>负责角色</span>
                <select
                  value={selectedNode.assignedRole}
                  onChange={e => updateNode(selectedNode.id, { assignedRole: e.target.value as WorkflowRole })}
                >
                  {ROLE_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </label>

              <label className="wf-insp-check">
                <input
                  type="checkbox"
                  checked={selectedNode.enabled}
                  disabled={CORE_LOCKED_IDS.has(selectedNode.id)}
                  onChange={e => updateNode(selectedNode.id, { enabled: e.target.checked })}
                />
                <span>启用该节点{CORE_LOCKED_IDS.has(selectedNode.id) ? '（核心必选）' : ''}</span>
              </label>

              <label className="wf-insp-check">
                <input
                  type="checkbox"
                  checked={selectedNode.requireHumanApproval}
                  onChange={e => updateNode(selectedNode.id, { requireHumanApproval: e.target.checked })}
                />
                <span>完成后暂停等待人工审批门禁</span>
              </label>

              <label className="wf-insp-field">
                <span>前置依赖（dependsOn）</span>
                <input
                  type="text"
                  placeholder="逗号分隔，如 spec, planning"
                  value={selectedNode.dependsOn.join(', ')}
                  onChange={e => updateNode(selectedNode.id, {
                    dependsOn: e.target.value.split(/[,，\s]+/u).map(s => s.trim()).filter(Boolean),
                  })}
                />
              </label>

              <label className="wf-insp-field">
                <span>写入路径范围（writePaths，并行冲突检测）</span>
                <input
                  type="text"
                  placeholder="如 src/, tests/"
                  value={(selectedNode.writePaths || []).join(', ')}
                  onChange={e => updateNode(selectedNode.id, {
                    writePaths: e.target.value.split(/[,，\s]+/u).map(s => s.trim()).filter(Boolean),
                  })}
                />
              </label>
            </aside>
          )}
        </div>
      ) : (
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
      )}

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

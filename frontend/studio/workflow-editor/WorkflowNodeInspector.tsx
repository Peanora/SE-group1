import { useState } from 'react';
import { Trash2, X } from 'lucide-react';
import type {
  ExecutionMode,
  WorkflowNodeConfig,
  WorkflowNodeKind,
  WorkflowRole,
} from '../types';
import {
  describeNodeExecutionSupport,
  isNodeRequiredForMode,
  KIND_OPTIONS,
  phaseZoneOf,
  ROLE_OPTIONS,
} from '../workflow-editor-helpers';

export interface WorkflowNodeInspectorProps {
  node: WorkflowNodeConfig;
  allNodes: WorkflowNodeConfig[];
  executionMode: ExecutionMode;
  onUpdateNode: (id: string, patch: Partial<WorkflowNodeConfig>) => void;
  onRemoveNode: (id: string) => void;
  onFocusNode: (nodeId: string) => void;
}

export function WorkflowNodeInspector({
  node,
  allNodes,
  executionMode,
  onUpdateNode,
  onRemoveNode,
  onFocusNode,
}: WorkflowNodeInspectorProps) {
  const [writePathDraft, setWritePathDraft] = useState('');

  const support = describeNodeExecutionSupport(node, executionMode, allNodes);
  const required = isNodeRequiredForMode(node.id, executionMode);
  const candidateDeps = allNodes.filter(n => n.id !== node.id && !node.dependsOn.includes(n.id));

  const handleAddWritePath = (raw: string) => {
    const parts = raw.split(/[,，\s]+/u).map(s => s.trim()).filter(Boolean);
    if (!parts.length) return;
    const merged = [...new Set([...(node.writePaths || []), ...parts])];
    onUpdateNode(node.id, { writePaths: merged });
    setWritePathDraft('');
  };

  return (
    <aside className="wf-right-inspector" data-testid="wf-canvas-inspector">
      <div className="wf-node-inspector-head">
        <div>
          <div className="wf-insp-kicker">
            <code>{node.id}</code>
            <span className="wf-rf-pill">{phaseZoneOf(node.id).label}</span>
            {required && <span className="wf-rf-pill is-core">当前模式必选</span>}
          </div>
          <h4>{node.title || node.id}</h4>
        </div>
        {!required && (
          <button
            type="button"
            className="st-icon-btn"
            title="删除节点"
            onClick={() => onRemoveNode(node.id)}
          >
            <Trash2 size={14} />
          </button>
        )}
      </div>

      <div className="wf-insp-scroll">
        <div
          className={`wf-exec-support-box ${
            support.executable === 'unsupported' || support.executable === 'ignored'
              ? 'is-warn'
              : support.executable === 'full'
                ? 'is-full'
                : ''
          }`}
          data-testid="wf-node-exec-support"
        >
          <strong>运行支持：{support.label}</strong>
          <span>{support.detail}</span>
        </div>

        {node.id === 'coding' && executionMode === 'greenfield' && (
          <div className="wf-staged-inspector-card" data-testid="wf-coding-staged-info">
            <strong>分阶段 MVP 切分支研发节奏</strong>
            <ol>
              <li><b>V0 · MVP 基线</b>：先交付可运行入口、核心页与开发自测，过快检/验收后锁基线。</li>
              <li><b>切分支并行（V1 / V2…）</b>：按阶段切出独立 Worktree 分支并行实现模块，避免文件写入冲突。</li>
              <li><b>合并收口</b>：每阶段增量审查与复盘，汇总后进入 03 独立验收与交付区。</li>
            </ol>
            <small>具体阶段卡、切分支条件（快检/验收）与并行人数（1~3 席）可在「启动新运行」时细调。</small>
          </div>
        )}

        <div className="wf-insp-toggles">
          <label className="wf-switch-row">
            <span>启用该节点{required ? '（当前模式必选）' : ''}</span>
            <input
              type="checkbox"
              checked={node.enabled}
              disabled={required}
              onChange={e => onUpdateNode(node.id, { enabled: e.target.checked })}
            />
          </label>
          <label className="wf-switch-row">
            <span>完成后暂停等待人工审批</span>
            <input
              type="checkbox"
              checked={node.requireHumanApproval}
              onChange={e => onUpdateNode(node.id, { requireHumanApproval: e.target.checked })}
            />
          </label>
        </div>

        <label className="wf-insp-field">
          <span>节点名称</span>
          <input
            type="text"
            value={node.title}
            onChange={e => onUpdateNode(node.id, { title: e.target.value })}
          />
        </label>

        <div className="wf-insp-two">
          <label className="wf-insp-field">
            <span>节点类型</span>
            <select
              value={node.kind}
              onChange={e => onUpdateNode(node.id, { kind: e.target.value as WorkflowNodeKind })}
            >
              {KIND_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            </select>
          </label>
          <label className="wf-insp-field">
            <span>最大重试</span>
            <input
              type="number"
              min={1}
              max={5}
              value={node.maxRetries ?? 2}
              onChange={e => onUpdateNode(node.id, { maxRetries: Math.max(1, Math.min(5, Number(e.target.value) || 1)) })}
            />
          </label>
        </div>

        <label className="wf-insp-field">
          <span>负责角色</span>
          <select
            value={node.assignedRole}
            onChange={e => onUpdateNode(node.id, { assignedRole: e.target.value as WorkflowRole })}
          >
            {ROLE_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
        </label>

        <div className="wf-insp-field">
          <span>前置依赖（dependsOn）</span>
          <div className="wf-chip-picker">
            {node.dependsOn.length === 0 && <span className="wf-chip-empty">无前置依赖（起始节点）</span>}
            {node.dependsOn.map(depId => {
              const depNode = allNodes.find(n => n.id === depId);
              return (
                <span key={depId} className="wf-dep-chip">
                  <button type="button" className="wf-dep-jump" onClick={() => onFocusNode(depId)} title="定位到该节点">
                    {depNode ? `${depNode.title} (${depId})` : depId}
                  </button>
                  <button
                    type="button"
                    className="wf-dep-del"
                    aria-label={`移除前置依赖 ${depId}`}
                    onClick={() => onUpdateNode(node.id, { dependsOn: node.dependsOn.filter(d => d !== depId) })}
                  >
                    <X size={11} />
                  </button>
                </span>
              );
            })}
          </div>
          {candidateDeps.length > 0 && (
            <select
              aria-label="添加前置依赖"
              value=""
              onChange={e => {
                const val = e.target.value;
                if (val) onUpdateNode(node.id, { dependsOn: [...node.dependsOn, val] });
              }}
            >
              <option value="">+ 选择上游节点添加依赖…</option>
              {candidateDeps.map(n => (
                <option key={n.id} value={n.id}>{n.title || n.id} ({n.id})</option>
              ))}
            </select>
          )}
        </div>

        <div className="wf-insp-field">
          <span>写入路径范围（并行冲突检测）</span>
          <div className="wf-chip-picker">
            {(node.writePaths || []).length === 0 && <span className="wf-chip-empty">未限定路径</span>}
            {(node.writePaths || []).map(p => (
              <span key={p} className="wf-dep-chip is-path">
                <code>{p}</code>
                <button
                  type="button"
                  className="wf-dep-del"
                  aria-label={`移除写入路径 ${p}`}
                  onClick={() => onUpdateNode(node.id, { writePaths: (node.writePaths || []).filter(item => item !== p) })}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
          <div className="wf-path-add-row">
            <input
              type="text"
              placeholder="输入路径前缀回车，如 src/"
              value={writePathDraft}
              onChange={e => setWritePathDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ',') {
                  e.preventDefault();
                  handleAddWritePath(writePathDraft);
                }
              }}
            />
            <button
              type="button"
              className="st-btn st-btn-ghost st-btn-sm"
              disabled={!writePathDraft.trim()}
              onClick={() => handleAddWritePath(writePathDraft)}
            >
              添加
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}

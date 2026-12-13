import { Trash2 } from 'lucide-react';
import type {
  ExecutionMode,
  WorkflowNodeConfig,
  WorkflowNodeKind,
  WorkflowRole,
} from '../types';
import {
  isNodeRequiredForMode,
  KIND_OPTIONS,
  ROLE_OPTIONS,
} from '../workflow-editor-helpers';

export interface WorkflowNodesTableProps {
  nodes: WorkflowNodeConfig[];
  executionMode: ExecutionMode;
  selectedNodeId: string;
  affectedSet: ReadonlySet<string>;
  onSelectNode: (nodeId: string) => void;
  onUpdateNode: (id: string, patch: Partial<WorkflowNodeConfig>) => void;
  onRemoveNode: (id: string) => void;
}

export function WorkflowNodesTable({
  nodes,
  executionMode,
  selectedNodeId,
  affectedSet,
  onSelectNode,
  onUpdateNode,
  onRemoveNode,
}: WorkflowNodesTableProps) {
  return (
    <div className="wf-table-scroll">
      <table className="wf-nodes-table">
        <thead>
          <tr>
            <th>启用</th>
            <th>节点 ID 与名称</th>
            <th>类型</th>
            <th>负责角色</th>
            <th>前置依赖 (dependsOn)</th>
            <th>写入路径 (writePaths)</th>
            <th>人工门禁</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map(node => {
            const isRequired = isNodeRequiredForMode(node.id, executionMode);
            const isImpacted = affectedSet.has(node.id);
            return (
              <tr
                key={node.id}
                className={`${!node.enabled ? 'is-disabled' : ''} ${isImpacted ? 'is-impacted' : ''} ${selectedNodeId === node.id ? 'is-selected' : ''}`}
                onClick={() => onSelectNode(node.id)}
              >
                <td>
                  <input
                    type="checkbox"
                    aria-label={`启用 ${node.id}`}
                    checked={node.enabled}
                    disabled={isRequired}
                    onChange={e => onUpdateNode(node.id, { enabled: e.target.checked })}
                  />
                </td>
                <td>
                  <div className="wf-node-id-cell">
                    <code>{node.id}</code>
                    {isRequired && <span className="wf-rf-pill is-core">必选</span>}
                    {isImpacted && <span className="wf-impact-pill">受影响</span>}
                  </div>
                  <input
                    type="text"
                    className="wf-inline-input"
                    value={node.title}
                    onChange={e => onUpdateNode(node.id, { title: e.target.value })}
                  />
                </td>
                <td>
                  <select
                    className="wf-inline-select"
                    value={node.kind}
                    onChange={e => onUpdateNode(node.id, { kind: e.target.value as WorkflowNodeKind })}
                  >
                    {KIND_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                  </select>
                </td>
                <td>
                  <select
                    className="wf-inline-select"
                    value={node.assignedRole}
                    onChange={e => onUpdateNode(node.id, { assignedRole: e.target.value as WorkflowRole })}
                  >
                    {ROLE_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                  </select>
                </td>
                <td>
                  <input
                    type="text"
                    className="wf-inline-input"
                    placeholder="逗号分隔，如 spec, planning"
                    value={node.dependsOn.join(', ')}
                    onChange={e => onUpdateNode(node.id, {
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
                    onChange={e => onUpdateNode(node.id, {
                      writePaths: e.target.value.split(/[,，\s]+/u).map(s => s.trim()).filter(Boolean),
                    })}
                  />
                </td>
                <td style={{ textAlign: 'center' }}>
                  <input
                    type="checkbox"
                    aria-label={`人工门禁 ${node.id}`}
                    checked={node.requireHumanApproval}
                    onChange={e => onUpdateNode(node.id, { requireHumanApproval: e.target.checked })}
                  />
                </td>
                <td>
                  {!isRequired ? (
                    <button
                      type="button"
                      className="st-icon-btn"
                      title="删除节点"
                      onClick={() => onRemoveNode(node.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  ) : (
                    <span className="st-mono-muted">必选</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

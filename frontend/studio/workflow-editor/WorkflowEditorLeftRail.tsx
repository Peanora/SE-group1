import {
  Boxes,
  Flag,
  History,
  Play,
  Plus,
  RotateCcw,
  Save,
  ShieldCheck,
  Trash2,
  Wrench,
} from 'lucide-react';
import { useState } from 'react';
import type {
  ExecutionMode,
  RunRecord,
  WorkflowNodeConfig,
  WorkflowNodeKind,
  WorkflowVersionRecord,
} from '../types';
import { BUILTIN_WORKFLOW_MODULES, type ReusableWorkflowModule } from './workflow-modules';
export { BUILTIN_WORKFLOW_MODULES, type ReusableWorkflowModule };

export interface WorkflowEditorLeftRailProps {
  executionMode: ExecutionMode;
  versions: WorkflowVersionRecord[];
  currentRun?: RunRecord | null;
  currentNodes?: WorkflowNodeConfig[];
  savedModules?: ReusableWorkflowModule[];
  lockLabel: string;
  busy: boolean;
  onLockLabelChange: (label: string) => void;
  onAddNode: (kind: WorkflowNodeKind) => void;
  onApplyModule?: (mod: ReusableWorkflowModule) => void;
  onSaveCurrentModule?: (name: string) => void;
  onDeleteModule?: (id: string) => void;
  onLoadVersionToDraft: (version: WorkflowVersionRecord) => void;
  onLaunchVersion?: (version: WorkflowVersionRecord) => Promise<void>;
}

export function WorkflowEditorLeftRail({
  executionMode,
  versions,
  currentRun,
  savedModules = [],
  lockLabel,
  busy,
  onLockLabelChange,
  onAddNode,
  onApplyModule,
  onSaveCurrentModule,
  onDeleteModule,
  onLoadVersionToDraft,
  onLaunchVersion,
}: WorkflowEditorLeftRailProps) {
  const [moduleName, setModuleName] = useState('');
  const allModules = [...BUILTIN_WORKFLOW_MODULES, ...savedModules];
  return (
    <aside className="wf-left-rail">
      <div className="wf-rail-section">
        <div className="wf-rail-head">节点组件库</div>
        <div className="wf-palette-btns">
          <button
            type="button"
            className="wf-pal-btn"
            onClick={() => onAddNode('human_gate')}
            disabled={busy}
            title={executionMode === 'brownfield'
              ? '存量状态机支持到达后暂停等待人工审批'
              : '绿地模式支持串联在编码前、coding→api_test 或 review→release 之间暂停审批'}
          >
            <ShieldCheck size={14} />
            <div>
              <strong>人工审批门禁</strong>
              <span>{executionMode === 'brownfield' ? '存量模式暂停等待审批' : '编码前/验收前后暂停审批'}</span>
            </div>
            <Plus size={13} />
          </button>
          <button
            type="button"
            className={`wf-pal-btn${executionMode === 'greenfield' ? ' is-scope-limited' : ''}`}
            onClick={() => onAddNode('checkpoint')}
            disabled={busy}
            title={executionMode === 'brownfield' ? '须排在 coding 之后，在 Worktree 中创建真实 Git 检查点' : '仅存量模式执行；绿地模式不调度自定义节点'}
          >
            <Flag size={14} />
            <div>
              <strong>质量检查点</strong>
              <span>{executionMode === 'brownfield' ? 'coding 后创建 Git 检查点' : '仅存量模式可执行'}</span>
            </div>
            <Plus size={13} />
          </button>
          <button
            type="button"
            className="wf-pal-btn is-scope-limited"
            onClick={() => onAddNode('task')}
            disabled={busy}
            title="后端尚未绑定自定义工程任务执行处理器；存量运行会报错失败，绿地模式不会调度"
          >
            <Wrench size={14} />
            <div>
              <strong>自定义任务（占位）</strong>
              <span>暂未绑定执行器 · 运行会失败</span>
            </div>
            <Plus size={13} />
          </button>
        </div>
      </div>

      {onApplyModule && (
        <div className="wf-rail-section" data-testid="wf-reusable-modules">
          <div className="wf-rail-head">
            <span><Boxes size={12} /> 可复用模块库 ({allModules.length})</span>
          </div>
          <div className="wf-palette-btns">
            {allModules.map(mod => (
              <div key={mod.id} style={{ display: 'flex', gap: 4, alignItems: 'stretch' }}>
                <button
                  type="button"
                  className="wf-pal-btn"
                  style={{ flex: 1 }}
                  disabled={busy}
                  title={`${mod.description}（输入端口：${mod.inputPort} → 输出端口：${mod.outputPort}）`}
                  onClick={() => onApplyModule(mod)}
                >
                  <Boxes size={13} />
                  <div>
                    <strong>{mod.name}</strong>
                    <span>{mod.inputPort} → {mod.outputPort}</span>
                  </div>
                  <Plus size={12} />
                </button>
                {!mod.builtin && onDeleteModule && (
                  <button
                    type="button"
                    className="st-icon-btn"
                    title="移除自定义模块"
                    onClick={() => onDeleteModule(mod.id)}
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            ))}
          </div>
          {onSaveCurrentModule && (
            <div style={{ display: 'flex', gap: 4, marginTop: 6 }}>
              <input
                type="text"
                className="wf-rail-lock-input"
                style={{ margin: 0, flex: 1 }}
                placeholder="将当前自定义门禁存为模块…"
                value={moduleName}
                onChange={e => setModuleName(e.target.value)}
              />
              <button
                type="button"
                className="st-btn st-btn-ghost st-btn-sm"
                disabled={busy || !moduleName.trim()}
                title="保存当前工作流中的自定义节点组合，供其他项目复用"
                onClick={() => {
                  onSaveCurrentModule(moduleName.trim());
                  setModuleName('');
                }}
              >
                <Save size={11} />
              </button>
            </div>
          )}
        </div>
      )}

      <div className="wf-rail-section wf-versions-section" data-testid="wf-versions-list">
        <div className="wf-rail-head">
          <span><History size={12} /> 已锁定版本 ({versions.length})</span>
        </div>
        <input
          type="text"
          className="wf-rail-lock-input"
          placeholder="下次锁版备注（可选）"
          value={lockLabel}
          onChange={e => onLockLabelChange(e.target.value)}
        />
        {versions.length === 0 ? (
          <p className="wf-rail-empty">校验通过后点击右上角「锁定版本」生成不可变快照，即可按该版本启动运行。</p>
        ) : (
          <div className="wf-version-list">
            {versions.map(v => {
              const isCurrentRunVer = Boolean(
                currentRun && (
                  currentRun.workflowVersionId === v.id
                  || (currentRun.workflowVersionTag && currentRun.workflowVersionTag === v.versionTag)
                ),
              );
              return (
                <div key={v.id} className={`wf-version-card${isCurrentRunVer ? ' is-current-run' : ''}`}>
                  <div className="wf-ver-top">
                    <strong>{v.versionTag}</strong>
                    {isCurrentRunVer ? <span className="wf-ver-active-tag">当前运行</span> : <code>{v.graphSha256.slice(0, 7)}</code>}
                  </div>
                  <div className="wf-ver-label" title={v.label}>{v.label}</div>
                  <div className="wf-ver-meta">
                    {v.graph.executionMode === 'brownfield' ? '存量' : '绿地'} · {v.graph.nodes.filter(n => n.enabled).length}/{v.graph.nodes.length} 启用
                  </div>
                  <div className="wf-ver-actions">
                    <button
                      type="button"
                      className="st-btn st-btn-ghost st-btn-sm"
                      title="载入草稿继续修改"
                      onClick={() => onLoadVersionToDraft(v)}
                    >
                      <RotateCcw size={11} /> 载入草稿
                    </button>
                    {onLaunchVersion && (
                      <button
                        type="button"
                        className="st-btn st-btn-primary st-btn-sm"
                        data-testid={`wf-launch-${v.versionTag}`}
                        disabled={busy}
                        onClick={() => void onLaunchVersion(v)}
                      >
                        <Play size={11} /> 启动
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}

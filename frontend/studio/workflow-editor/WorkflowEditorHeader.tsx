import {
  AlertTriangle,
  CheckCircle2,
  FolderGit2,
  GitBranch,
  Lock,
  Redo2,
  ShieldAlert,
  Table2,
  Undo2,
  X,
} from 'lucide-react';
import type {
  ExecutionMode,
  GitRepoInspection,
  RunRecord,
  WorkflowGraphDraft,
  WorkflowValidationReport,
} from '../types';
import {
  describeRunWorkflowVersion,
  summarizeDraftExecutableScope,
  type LiveCheckIssue,
} from '../workflow-editor-helpers';

export type WorkflowPresetKind = 'standard' | 'staged_mvp' | 'fast' | 'strict_gates';
export type WorkflowEditorViewMode = 'canvas' | 'table';

export interface WorkflowValidationSummary {
  liveErrors: LiveCheckIssue[];
  liveWarnings: LiveCheckIssue[];
  blockingErrorCount: number;
  isServerValidatedPass: boolean;
  isPendingRevalidation: boolean;
  validationTone: 'is-invalid' | 'is-valid' | 'is-pending';
}

export function summarizeValidationState(
  validation: WorkflowValidationReport | null,
  liveIssues: LiveCheckIssue[],
  dirty: boolean,
): WorkflowValidationSummary {
  const serverErrors = (validation?.issues ?? []).filter(i => i.level === 'error');
  const liveErrors = liveIssues.filter(i => i.level === 'error');
  const liveWarnings = liveIssues.filter(i => i.level === 'warning');
  const blockingErrorCount = dirty ? liveErrors.length : Math.max(serverErrors.length, liveErrors.length);
  const isServerValidatedPass = !dirty && Boolean(validation?.valid) && liveErrors.length === 0;
  const isPendingRevalidation = dirty && liveErrors.length === 0;
  const validationTone = blockingErrorCount > 0 ? 'is-invalid' : (isServerValidatedPass ? 'is-valid' : 'is-pending');
  return {
    liveErrors,
    liveWarnings,
    blockingErrorCount,
    isServerValidatedPass,
    isPendingRevalidation,
    validationTone,
  };
}

export interface WorkflowEditorToolbarProps {
  draft: WorkflowGraphDraft;
  editorMode: WorkflowEditorViewMode;
  dirty: boolean;
  busy: boolean;
  canUndo: boolean;
  canRedo: boolean;
  lockDisabled: boolean;
  onExecutionModeChange: (mode: ExecutionMode) => void;
  onApplyPreset: (preset: WorkflowPresetKind) => void;
  onPatchDraft: (patch: Partial<WorkflowGraphDraft>) => void;
  onEditorModeChange: (mode: WorkflowEditorViewMode) => void;
  onUndo: () => void;
  onRedo: () => void;
  onSaveAndValidate: () => void;
  onLockVersion: () => void;
}

export function WorkflowEditorToolbar({
  draft,
  editorMode,
  dirty,
  busy,
  canUndo,
  canRedo,
  lockDisabled,
  onExecutionModeChange,
  onApplyPreset,
  onPatchDraft,
  onEditorModeChange,
  onUndo,
  onRedo,
  onSaveAndValidate,
  onLockVersion,
}: WorkflowEditorToolbarProps) {
  return (
    <div className="wf-ide-toolbar">
      <div className="wf-ide-toolbar-left">
        <select
          className="wf-tb-select"
          data-testid="wf-execution-mode"
          aria-label="研发模式"
          value={draft.executionMode}
          onChange={e => onExecutionModeChange(e.target.value === 'brownfield' ? 'brownfield' : 'greenfield')}
        >
          <option value="greenfield">绿地新建 (0→1 全栈)</option>
          <option value="brownfield">存量改造 (本地 Git 仓库)</option>
        </select>

        <div className="wf-tb-presets" role="group" aria-label="预设模板">
          <button type="button" className="wf-tb-chip is-staged" onClick={() => onApplyPreset('staged_mvp')}>MVP 分阶段</button>
          <button type="button" className="wf-tb-chip" onClick={() => onApplyPreset('standard')}>标准 10 步</button>
          <button type="button" className="wf-tb-chip" onClick={() => onApplyPreset('fast')}>快速交付</button>
          <button type="button" className="wf-tb-chip" onClick={() => onApplyPreset('strict_gates')}>严格门禁</button>
        </div>

        <label className="wf-tb-check" title="开启需求会议第 2 轮三席交叉质疑">
          <input
            type="checkbox"
            data-testid="wf-cross-critique-toggle"
            checked={draft.enableCrossCritique !== false}
            onChange={e => onPatchDraft({ enableCrossCritique: e.target.checked })}
          />
          <span>三席交叉质疑</span>
        </label>

        {draft.executionMode === 'brownfield' && (
          <label className="wf-tb-check" title="验收发现新问题时继续派工。同一故障反复出现或预算不足时停止。">
            <input type="checkbox" checked={!!draft.continuousRework}
              onChange={e => onPatchDraft({ continuousRework: e.target.checked })} />
            <span>主管持续返工</span>
          </label>
        )}
        <label className="wf-tb-num" title="含首次执行，设为 1 时首错停止">
          <span>{draft.continuousRework ? '同一故障轮次' : '返工上限'}</span>
          <input
            type="number"
            min={1}
            max={5}
            value={draft.maxReworkRounds}
            onChange={e => onPatchDraft({ maxReworkRounds: Number(e.target.value) || 3 })}
          />
        </label>
      </div>

      <div className="wf-ide-toolbar-right">
        <div className="st-segmented st-segmented-sm" role="tablist" aria-label="编辑模式切换">
          <button
            type="button"
            role="tab"
            aria-selected={editorMode === 'canvas'}
            data-testid="wf-editor-view-canvas"
            onClick={() => onEditorModeChange('canvas')}
          >
            <GitBranch size={12} /> 画布
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={editorMode === 'table'}
            data-testid="wf-editor-view-table"
            onClick={() => onEditorModeChange('table')}
          >
            <Table2 size={12} /> 表格
          </button>
        </div>

        <div className="wf-tb-history">
          <button type="button" className="st-icon-btn" onClick={onUndo} disabled={!canUndo} title="撤销 (Ctrl+Z)">
            <Undo2 size={14} />
          </button>
          <button type="button" className="st-icon-btn" onClick={onRedo} disabled={!canRedo} title="重做 (Ctrl+Shift+Z)">
            <Redo2 size={14} />
          </button>
        </div>

        <button
          type="button"
          className="st-btn st-btn-ghost st-btn-sm"
          data-testid="wf-validate-btn"
          onClick={onSaveAndValidate}
          disabled={busy}
        >
          <CheckCircle2 size={13} /> {dirty ? '保存校验*' : '保存校验'}
        </button>

        <button
          type="button"
          className="st-btn st-btn-primary st-btn-sm"
          data-testid="wf-lock-btn"
          onClick={onLockVersion}
          disabled={busy || lockDisabled}
        >
          <Lock size={13} /> 锁定版本
        </button>
      </div>
    </div>
  );
}

export interface WorkflowStatusBannersProps {
  draft: WorkflowGraphDraft;
  dirty: boolean;
  busy: boolean;
  error: string;
  currentRun?: RunRecord | null;
  repoInfo: GitRepoInspection | null;
  validation: WorkflowValidationReport | null;
  liveIssues: LiveCheckIssue[];
  validationSummary: WorkflowValidationSummary;
  affectedIds: string[];
  onDismissError: () => void;
  onPatchDraft: (patch: Partial<WorkflowGraphDraft>) => void;
  onInspectRepo: () => void;
  onFocusNode: (nodeId: string) => void;
}

export function WorkflowStatusBanners({
  draft,
  dirty,
  busy,
  error,
  currentRun,
  repoInfo,
  validation,
  liveIssues,
  validationSummary,
  affectedIds,
  onDismissError,
  onPatchDraft,
  onInspectRepo,
  onFocusNode,
}: WorkflowStatusBannersProps) {
  const runVersion = describeRunWorkflowVersion(currentRun ?? null);
  const scopeSummary = summarizeDraftExecutableScope(draft);
  const {
    liveErrors,
    liveWarnings,
    blockingErrorCount,
    isServerValidatedPass,
    isPendingRevalidation,
    validationTone,
  } = validationSummary;

  const hasIssueItems = (dirty ? liveIssues.length : (validation?.issues?.length ?? 0) + liveWarnings.length + liveErrors.length) > 0;

  return (
    <>
      <div className="wf-draft-scope-banner" data-testid="wf-draft-scope-banner">
        <div className="wf-scope-row">
          <div className="wf-scope-cluster">
            <span className={`wf-scope-tag ${dirty ? 'is-draft' : 'is-saved'}`}>
              {dirty ? '编辑中 · 项目草稿（未保存）' : '项目草稿（已保存，未锁版）'}
            </span>
            {draft.baseVersionTag && (
              <span className="wf-scope-note">基线：<code>{draft.baseVersionTag}</code></span>
            )}
            <span className="wf-scope-note">保存草稿不会修改历史运行；须锁定版本并启动新运行才生效。</span>
          </div>
          {currentRun && (
            <span
              className="wf-scope-tag is-run"
              data-testid="wf-current-run-version"
              title={runVersion.summary}
            >
              当前运行快照：{runVersion.tag}
            </span>
          )}
        </div>
        <div className="wf-scope-note" data-testid="wf-executable-scope">
          <strong>{scopeSummary.modeTitle}：</strong>
          {scopeSummary.summary}
          {scopeSummary.ignoredNodeIds.length > 0 && (
            <span className="wf-scope-warn-inline"> · 当前草稿中 {scopeSummary.ignoredNodeIds.join(', ')} 在绿地模式不会被调度。</span>
          )}
          {scopeSummary.unsupportedNodeIds.length > 0 && (
            <span className="wf-scope-warn-inline"> · 当前草稿中 {scopeSummary.unsupportedNodeIds.join(', ')} 在运行时将报错失败。</span>
          )}
        </div>
      </div>

      {error && (
        <div className="st-error-bar" role="alert" data-testid="wf-editor-error">
          <span>{error}</span>
          <button type="button" onClick={onDismissError} aria-label="关闭"><X size={14} /></button>
        </div>
      )}

      {draft.executionMode === 'brownfield' && (
        <div className="wf-repo-strip" data-testid="wf-brownfield-box">
          <div className="wf-repo-row">
            <FolderGit2 size={14} />
            <input
              type="text"
              data-testid="wf-repo-path-input"
              placeholder="输入本地 Git 仓库根目录绝对路径，例如 E:\my-node-project"
              value={draft.targetRepoPath || ''}
              onChange={e => onPatchDraft({ targetRepoPath: e.target.value })}
            />
            <button type="button" className="st-btn st-btn-sm st-btn-ghost" data-testid="wf-inspect-repo-btn" onClick={onInspectRepo} disabled={busy}>
              检测仓库与测试
            </button>
          </div>
          {repoInfo && (
            <div className="wf-repo-meta">
              {repoInfo.techStack && <span>技术栈 <code>{repoInfo.techStack}</code></span>}
              <span>分支 <code>{repoInfo.defaultBranch}</code></span>
              <span>基线 <code>{repoInfo.sourceCommit.slice(0, 10)}</code></span>
              <span>跟踪文件 <strong>{repoInfo.existingPaths.length}</strong></span>
              <span>测试命令 <code>{repoInfo.testCommands.map(t => t.command).join(', ') || 'npm test'}</code></span>
            </div>
          )}
        </div>
      )}

      {(validation || liveIssues.length > 0) && (
        <div
          className={`wf-validation-strip ${validationTone}`}
          data-testid="wf-validation-box"
        >
          <div className="wf-val-head">
            {isServerValidatedPass ? <CheckCircle2 size={14} /> : <ShieldAlert size={14} />}
            <strong>
              {blockingErrorCount > 0
                ? `存在 ${blockingErrorCount} 项阻断错误（点击定位节点修复）`
                : isPendingRevalidation
                  ? '本地预检无阻断错误（有未保存修改，请点击「保存校验」执行服务端三层校验）'
                  : '服务端三层校验通过（无环 / 阶段顺序合法 / 写路径无冲突）'}
            </strong>
            {dirty && <span className="wf-dirty-pill">草稿未保存</span>}
            {affectedIds.length > 0 && (
              <span className="wf-impact-badge">影响下游：{affectedIds.join(' → ')}</span>
            )}
          </div>
          {hasIssueItems && (
            <ul className="wf-val-list">
              {(dirty ? liveIssues : liveWarnings).map(issue => (
                <li key={issue.id} className={`is-${issue.level}`}>
                  <AlertTriangle size={12} />
                  {issue.nodeId ? (
                    <button type="button" className="wf-val-jump" onClick={() => onFocusNode(issue.nodeId!)}>
                      <code>[{issue.level === 'warning' ? '范围提示' : '本地预检'}] {issue.nodeId}</code> {issue.message}
                    </button>
                  ) : (
                    <span><code>[{issue.level === 'warning' ? '范围提示' : '本地预检'}]</code> {issue.message}</span>
                  )}
                </li>
              ))}
              {!dirty && (validation?.issues ?? []).map(issue => (
                <li key={issue.id} className={`is-${issue.level}`}>
                  <AlertTriangle size={12} />
                  {issue.nodeId ? (
                    <button type="button" className="wf-val-jump" onClick={() => onFocusNode(issue.nodeId!)}>
                      <code>[{issue.layer.toUpperCase()}] {issue.nodeId}</code> {issue.message}（{issue.suggestion}）
                    </button>
                  ) : (
                    <span><code>[{issue.layer.toUpperCase()}]</code> {issue.message}（{issue.suggestion}）</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}

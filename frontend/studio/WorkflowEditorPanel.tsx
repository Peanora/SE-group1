import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { studioApi } from './api';
import type {
  ExecutionMode,
  GitRepoInspection,
  RunRecord,
  WorkflowGraphDraft,
  WorkflowNodeConfig,
  WorkflowNodeKind,
  WorkflowValidationReport,
  WorkflowVersionRecord,
} from './types';
import {
  applyPresetToDraft, computeWorkflowPositions, createCustomNodeTemplate,
  describeWorkflowApiError, isNodeRequiredForMode, runClientLiveChecks,
} from './workflow-editor-helpers';
import { WorkflowEditorCanvas, type FocusNodeRequest, type NodePositionMap } from './workflow-editor/WorkflowEditorCanvas';
import { summarizeValidationState, WorkflowEditorToolbar, WorkflowStatusBanners, type WorkflowEditorViewMode, type WorkflowPresetKind } from './workflow-editor/WorkflowEditorHeader';
import { WorkflowEditorLeftRail } from './workflow-editor/WorkflowEditorLeftRail';
import { useWorkflowModules } from './workflow-editor/workflow-modules';
import { WorkflowNodeInspector } from './workflow-editor/WorkflowNodeInspector';
import { WorkflowNodesTable } from './workflow-editor/WorkflowNodesTable';
import './workflow-editor-overrides.css';

export function WorkflowEditorPanel({
  projectId,
  currentRun,
  onLaunchVersion,
  onToast,
}: {
  projectId: string;
  currentRun?: RunRecord | null;
  onLaunchVersion?: (version: WorkflowVersionRecord) => Promise<void>;
  onToast?: (msg: string) => void;
}) {
  const [draft, setDraft] = useState<WorkflowGraphDraft | null>(null);
  const [undoStack, setUndoStack] = useState<WorkflowGraphDraft[]>([]);
  const [redoStack, setRedoStack] = useState<WorkflowGraphDraft[]>([]);
  const [dirty, setDirty] = useState(false);

  const [versions, setVersions] = useState<WorkflowVersionRecord[]>([]);
  const [validation, setValidation] = useState<WorkflowValidationReport | null>(null);
  const [affectedIds, setAffectedIds] = useState<string[]>([]);
  const [repoInfo, setRepoInfo] = useState<GitRepoInspection | null>(null);
  const [lockLabel, setLockLabel] = useState('');
  const [editorMode, setEditorMode] = useState<WorkflowEditorViewMode>('canvas');
  const [selectedNodeId, setSelectedNodeId] = useState<string>('meeting');
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [fitTick, setFitTick] = useState(0);
  const [focusNodeRequest, setFocusNodeRequest] = useState<FocusNodeRequest | null>(null);
  const [positions, setPositions] = useState<NodePositionMap>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const mutateDraft = useCallback((updater: (prev: WorkflowGraphDraft) => WorkflowGraphDraft) => {
    setDraft(prev => {
      if (!prev) return prev;
      const next = updater(prev);
      if (next === prev) return prev;
      setUndoStack(stack => [...stack.slice(-24), prev]);
      setRedoStack([]);
      setDirty(true);
      return next;
    });
  }, []);

  const handleUndo = useCallback(() => {
    setUndoStack(stack => {
      if (!stack.length || !draft) return stack;
      const previous = stack[stack.length - 1];
      setRedoStack(r => [...r, draft]);
      setDraft(previous);
      setDirty(true);
      return stack.slice(0, -1);
    });
  }, [draft]);

  const handleRedo = useCallback(() => {
    setRedoStack(stack => {
      if (!stack.length || !draft) return stack;
      const restored = stack[stack.length - 1];
      setUndoStack(u => [...u, draft]);
      setDraft(restored);
      setDirty(true);
      return stack.slice(0, -1);
    });
  }, [draft]);

  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const res = await studioApi.getWorkflowDraft(projectId);
      setDraft(res.draft);
      setUndoStack([]);
      setRedoStack([]);
      setDirty(false);
      setVersions(res.versions || []);
      setValidation(res.validation);
      setPositions(computeWorkflowPositions(res.draft.nodes, res.validation?.layers, res.draft.executionMode));
      setFitTick(t => t + 1);
      if (res.draft.nodes.length) {
        setSelectedNodeId(prev => (
          res.draft.nodes.some(n => n.id === prev) ? prev : res.draft.nodes[0].id
        ));
      }
    } catch (err) {
      const parsed = describeWorkflowApiError('加载工作流草稿失败', err);
      setError(parsed.message);
      if (parsed.validation) setValidation(parsed.validation);
    } finally {
      setBusy(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const removeEdge = useCallback((source: string, target: string) => {
    mutateDraft(prev => ({
      ...prev,
      nodes: prev.nodes.map(n =>
        n.id === target ? { ...n, dependsOn: n.dependsOn.filter(d => d !== source) } : n,
      ),
    }));
    setSelectedEdgeId(null);
    onToast?.(`已移除依赖连线：${source} → ${target}（可 Ctrl+Z 撤销）`);
  }, [mutateDraft, onToast]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      const isEditingText = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !isEditingText) {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedEdgeId && !isEditingText) {
        e.preventDefault();
        const [src, tgt] = selectedEdgeId.split('->');
        if (src && tgt) removeEdge(src, tgt);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo, selectedEdgeId, removeEdge]);

  const updateNode = useCallback((id: string, patch: Partial<WorkflowNodeConfig>) => {
    mutateDraft(prev => ({
      ...prev,
      nodes: prev.nodes.map(n => (n.id === id ? { ...n, ...patch } : n)),
    }));
  }, [mutateDraft]);

  const addNodeFromLibrary = useCallback((kind: WorkflowNodeKind) => {
    if (!draft) return;
    const anchorId = draft.nodes.some(n => n.id === selectedNodeId) ? selectedNodeId : 'coding';
    const newNode = createCustomNodeTemplate(draft.nodes, kind, [anchorId]);
    mutateDraft(prev => {
      const nextNodes = [...prev.nodes];
      const releaseIdx = nextNodes.findIndex(n => n.id === 'release');
      if (releaseIdx >= 0) nextNodes.splice(releaseIdx, 0, newNode);
      else nextNodes.push(newNode);
      setPositions(computeWorkflowPositions(nextNodes, undefined, prev.executionMode));
      return { ...prev, nodes: nextNodes };
    });
    setSelectedNodeId(newNode.id);
    setSelectedEdgeId(null);
    setFocusNodeRequest(prev => ({ id: newNode.id, tick: (prev?.tick ?? 0) + 1 }));
    onToast?.(`已添加「${newNode.title}」，依赖前置节点 ${anchorId}`);
  }, [draft, selectedNodeId, mutateDraft, onToast]);

  const insertNodeBetween = useCallback((source: string, target: string) => {
    if (!draft) return;
    const newNode = createCustomNodeTemplate(draft.nodes, 'human_gate', [source]);
    mutateDraft(prev => {
      const nextNodes = prev.nodes.map(n => {
        if (n.id !== target) return n;
        const deps = n.dependsOn.filter(d => d !== source);
        if (!deps.includes(newNode.id)) deps.push(newNode.id);
        return { ...n, dependsOn: deps };
      });
      const tgtIdx = nextNodes.findIndex(n => n.id === target);
      if (tgtIdx >= 0) nextNodes.splice(tgtIdx, 0, newNode);
      else nextNodes.push(newNode);
      setPositions(computeWorkflowPositions(nextNodes, undefined, prev.executionMode));
      return { ...prev, nodes: nextNodes };
    });
    setSelectedNodeId(newNode.id);
    setSelectedEdgeId(null);
    setFocusNodeRequest(prev => ({ id: newNode.id, tick: (prev?.tick ?? 0) + 1 }));
    onToast?.(`已在 ${source} 与 ${target} 之间插入「${newNode.title}」`);
  }, [draft, mutateDraft, onToast]);

  const removeCustomNode = useCallback((id: string) => {
    mutateDraft(prev => {
      if (isNodeRequiredForMode(id, prev.executionMode)) return prev;
      const targetNode = prev.nodes.find(n => n.id === id);
      const upstream = targetNode?.dependsOn ?? [];
      const nextNodes = prev.nodes
        .filter(n => n.id !== id)
        .map(n => {
          if (!n.dependsOn.includes(id)) return n;
          const merged = [...new Set([...n.dependsOn.filter(d => d !== id), ...upstream])].filter(d => d !== n.id);
          return { ...n, dependsOn: merged };
        });
      setPositions(computeWorkflowPositions(nextNodes, undefined, prev.executionMode));
      return { ...prev, nodes: nextNodes };
    });
    if (selectedNodeId === id) setSelectedNodeId('intake');
  }, [mutateDraft, selectedNodeId]);

  const handleConnectNodes = useCallback((source: string, target: string) => {
    mutateDraft(prev => ({
      ...prev,
      nodes: prev.nodes.map(n => {
        if (n.id !== target || n.dependsOn.includes(source)) return n;
        return { ...n, dependsOn: [...n.dependsOn, source] };
      }),
    }));
    onToast?.(`已连接依赖：${source} → ${target}`);
  }, [mutateDraft, onToast]);

  const handlePositionsChange = useCallback((updates: NodePositionMap) => {
    setPositions(prev => ({ ...prev, ...updates }));
  }, []);

  const handleSelectNode = useCallback((nodeId: string) => {
    setSelectedNodeId(nodeId);
    setSelectedEdgeId(null);
  }, []);

  const handleAutoLayout = useCallback(() => {
    if (!draft) return;
    setPositions(computeWorkflowPositions(draft.nodes, validation?.layers, draft.executionMode));
    setFitTick(t => t + 1);
  }, [draft, validation?.layers]);

  const handleApplyPreset = useCallback((preset: WorkflowPresetKind) => {
    mutateDraft(prev => {
      const next = applyPresetToDraft(prev, preset);
      setPositions(computeWorkflowPositions(next.nodes, undefined, next.executionMode));
      return next;
    });
    setFitTick(t => t + 1);
    const labels: Record<WorkflowPresetKind, string> = {
      staged_mvp: 'MVP 分阶段切分支', standard: '标准 10 节点', fast: '快速交付', strict_gates: '严格门禁',
    };
    onToast?.(`已套用「${labels[preset]}」预设模板`);
  }, [mutateDraft, onToast]);

  const bumpFit = useCallback(() => setFitTick(t => t + 1), []);
  const { savedModules, applyModule, saveCurrentModule, deleteModule } = useWorkflowModules({
    draft, mutateDraft, setPositions, onAfterMutate: bumpFit, onToast,
  });

  const handleLoadVersionToDraft = useCallback((version: WorkflowVersionRecord) => {
    mutateDraft(() => {
      const cloned = structuredClone(version.graph);
      setPositions(computeWorkflowPositions(cloned.nodes));
      return cloned;
    });
    setFitTick(t => t + 1);
    onToast?.(`已将 ${version.versionTag} 载入草稿，可继续修改并锁版`);
  }, [mutateDraft, onToast]);

  const handleExecutionModeChange = useCallback((mode: ExecutionMode) => {
    mutateDraft(prev => {
      const next: WorkflowGraphDraft = {
        ...prev,
        executionMode: mode,
        nodes: prev.nodes.map(n => {
          if (n.id === 'meeting' && mode === 'brownfield') return { ...n, requireHumanApproval: false };
          if (n.id === 'e2e_test') return { ...n, enabled: mode === 'greenfield' };
          if (mode === 'greenfield' && isNodeRequiredForMode(n.id, 'greenfield')) return { ...n, enabled: true };
          return n;
        }),
      };
      setPositions(computeWorkflowPositions(next.nodes, undefined, mode));
      return next;
    });
  }, [mutateDraft]);

  const patchDraft = useCallback((patch: Partial<WorkflowGraphDraft>) => {
    mutateDraft(prev => ({ ...prev, ...patch }));
  }, [mutateDraft]);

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
      mutateDraft(prev => ({ ...prev, targetRepoPath: repo.repoPath, sourceCommit: repo.sourceCommit }));
      onToast?.(`已检测仓库（${repo.techStack || 'git'}）：分支 ${repo.defaultBranch} · 提交 ${repo.sourceCommit.slice(0, 8)} · ${repo.existingPaths.length} 个文件`);
    } catch (err) {
      setError(describeWorkflowApiError('Git 仓库检测失败', err).message);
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
      setDirty(false);
      setVersions(res.versions || []);
      setValidation(res.validation);
      setAffectedIds(res.impact?.affectedDownstreamIds || []);
      const blockingCount = (res.validation.issues || []).filter(i => i.level === 'error').length;
      onToast?.(
        res.validation.valid
          ? '工作流草稿已保存，服务端三层校验通过'
          : `草稿已保存，但存在 ${blockingCount} 项阻断校验错误（尚未满足锁版条件）`,
      );
    } catch (err) {
      const parsed = describeWorkflowApiError('保存工作流草稿失败', err);
      setError(parsed.message);
      if (parsed.validation) setValidation(parsed.validation);
    } finally {
      setBusy(false);
    }
  };

  const handleLockVersion = async () => {
    if (!draft) return;
    setBusy(true);
    setError('');
    try {
      const saved = await studioApi.saveWorkflowDraft(projectId, draft);
      setDraft(saved.draft);
      setDirty(false);
      setVersions(saved.versions || []);
      setValidation(saved.validation);
      setAffectedIds(saved.impact?.affectedDownstreamIds || []);
      if (!saved.validation.valid) {
        const parsed = describeWorkflowApiError('锁定版本被校验阻断', {
          status: 422,
          message: `工作流静态校验未通过（${saved.validation.issues.filter(i => i.level === 'error').length} 项阻断错误），请修复后再锁版。`,
          payload: { validation: saved.validation },
        });
        setError(parsed.message);
        return;
      }
      const { version } = await studioApi.lockWorkflowVersion(projectId, lockLabel.trim() || `定制流程 (${draft.executionMode})`);
      setLockLabel('');
      await load();
      onToast?.(`已锁定不可变工作流版本 ${version.versionTag}（SHA ${version.graphSha256.slice(0, 8)}）`);
    } catch (err) {
      const parsed = describeWorkflowApiError('锁定工作流版本失败', err);
      setError(parsed.message);
      if (parsed.validation) setValidation(parsed.validation);
    } finally {
      setBusy(false);
    }
  };

  const focusNode = useCallback((nodeId: string) => {
    setSelectedNodeId(nodeId);
    setSelectedEdgeId(null);
    setEditorMode('canvas');
    setFocusNodeRequest(prev => ({ id: nodeId, tick: (prev?.tick ?? 0) + 1 }));
  }, []);

  const liveIssues = useMemo(() => (draft ? runClientLiveChecks(draft) : []), [draft]);
  const affectedSet = useMemo(() => new Set(affectedIds), [affectedIds]);
  const errorNodeSet = useMemo(() => {
    const set = new Set<string>();
    for (const i of validation?.issues ?? []) if (i.level === 'error' && i.nodeId) set.add(i.nodeId);
    for (const i of liveIssues) if (i.level === 'error' && i.nodeId) set.add(i.nodeId);
    return set;
  }, [validation, liveIssues]);

  const validationSummary = useMemo(
    () => summarizeValidationState(validation, liveIssues, dirty),
    [validation, liveIssues, dirty],
  );

  if (!draft) {
    return (
      <div className="st-empty">
        <RefreshCw size={22} className="st-spin" />
        <p>正在加载工作流设计器…</p>
      </div>
    );
  }

  const selectedNode = draft.nodes.find(n => n.id === selectedNodeId) ?? draft.nodes[0] ?? null;

  return (
    <div className="wf-ide-root" data-testid="workflow-editor-panel">
      <WorkflowEditorToolbar
        draft={draft}
        editorMode={editorMode}
        dirty={dirty}
        busy={busy}
        canUndo={undoStack.length > 0}
        canRedo={redoStack.length > 0}
        lockDisabled={validationSummary.blockingErrorCount > 0}
        onExecutionModeChange={handleExecutionModeChange}
        onApplyPreset={handleApplyPreset}
        onPatchDraft={patchDraft}
        onEditorModeChange={setEditorMode}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onSaveAndValidate={() => void handleSaveAndValidate()}
        onLockVersion={() => void handleLockVersion()}
      />

      <WorkflowStatusBanners
        draft={draft}
        dirty={dirty}
        busy={busy}
        error={error}
        currentRun={currentRun}
        repoInfo={repoInfo}
        validation={validation}
        liveIssues={liveIssues}
        validationSummary={validationSummary}
        affectedIds={affectedIds}
        onDismissError={() => setError('')}
        onPatchDraft={patchDraft}
        onInspectRepo={() => void handleInspectRepo()}
        onFocusNode={focusNode}
      />

      <div className="wf-ide-body">
        <WorkflowEditorLeftRail
          executionMode={draft.executionMode} versions={versions} currentRun={currentRun} currentNodes={draft.nodes}
          savedModules={savedModules} lockLabel={lockLabel} busy={busy} onLockLabelChange={setLockLabel}
          onAddNode={addNodeFromLibrary} onApplyModule={applyModule} onSaveCurrentModule={saveCurrentModule}
          onDeleteModule={deleteModule} onLoadVersionToDraft={handleLoadVersionToDraft} onLaunchVersion={onLaunchVersion}
        />

        <div className="wf-center-stage">
          {editorMode === 'canvas' ? (
            <WorkflowEditorCanvas
              draft={draft}
              positions={positions}
              serverLayers={validation?.layers}
              currentRun={currentRun}
              selectedNodeId={selectedNodeId}
              selectedEdgeId={selectedEdgeId}
              affectedSet={affectedSet}
              errorNodeSet={errorNodeSet}
              fitTick={fitTick}
              focusNodeRequest={focusNodeRequest}
              onPositionsChange={handlePositionsChange}
              onConnectNodes={handleConnectNodes}
              onSelectNode={handleSelectNode}
              onSelectEdge={setSelectedEdgeId}
              onInsertBetween={insertNodeBetween}
              onDeleteEdge={removeEdge}
              onAutoLayout={handleAutoLayout}
            />
          ) : (
            <WorkflowNodesTable
              nodes={draft.nodes}
              executionMode={draft.executionMode}
              selectedNodeId={selectedNodeId}
              affectedSet={affectedSet}
              onSelectNode={handleSelectNode}
              onUpdateNode={updateNode}
              onRemoveNode={removeCustomNode}
            />
          )}
        </div>

        {selectedNode && (
          <WorkflowNodeInspector
            node={selectedNode}
            allNodes={draft.nodes}
            executionMode={draft.executionMode}
            onUpdateNode={updateNode}
            onRemoveNode={removeCustomNode}
            onFocusNode={focusNode}
          />
        )}
      </div>
    </div>
  );
}

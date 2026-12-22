import { useCallback, useState } from 'react';
import { computeWorkflowPositions, createCustomNodeTemplate } from '../workflow-editor-helpers';
import type { WorkflowGraphDraft, WorkflowNodeKind } from '../types';
import type { NodePositionMap } from './WorkflowEditorCanvas';

export interface ReusableWorkflowModule {
  id: string;
  name: string;
  description: string;
  inputPort: string;
  outputPort: string;
  builtin?: boolean;
  nodes: Array<{
    kind: WorkflowNodeKind;
    title: string;
    requireHumanApproval: boolean;
    afterNodeId: string;
    beforeNodeId: string;
  }>;
}

export const BUILTIN_WORKFLOW_MODULES: ReusableWorkflowModule[] = [
  {
    id: 'mod-spec-gate',
    name: '规格冻结人工拍板模块',
    description: '在 design_review → coding 之间插入受签发保护的人工确认门禁',
    inputPort: 'design_review',
    outputPort: 'coding',
    builtin: true,
    nodes: [{ kind: 'human_gate', title: '编码前规格签核', requireHumanApproval: true, afterNodeId: 'design_review', beforeNodeId: 'coding' }],
  },
  {
    id: 'mod-pre-qa-gate',
    name: '编码后验收前核查模块',
    description: '在 coding → api_test 之间插入代码变更确认门禁',
    inputPort: 'coding',
    outputPort: 'api_test',
    builtin: true,
    nodes: [{ kind: 'human_gate', title: '编码后验收前核对', requireHumanApproval: true, afterNodeId: 'coding', beforeNodeId: 'api_test' }],
  },
  {
    id: 'mod-release-signoff',
    name: '发布前终审签核模块',
    description: '在 review → release 之间插入最终上线拍板门禁',
    inputPort: 'review',
    outputPort: 'release',
    builtin: true,
    nodes: [{ kind: 'human_gate', title: '发布前终审签核', requireHumanApproval: true, afterNodeId: 'review', beforeNodeId: 'release' }],
  },
];

const SAVED_MODULES_KEY = 'taskflow.reusableWorkflowModules.v1';

function loadSavedModules(): ReusableWorkflowModule[] {
  try {
    const raw = window.localStorage.getItem(SAVED_MODULES_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function useWorkflowModules({
  draft,
  mutateDraft,
  setPositions,
  onAfterMutate,
  onToast,
}: {
  draft: WorkflowGraphDraft | null;
  mutateDraft: (updater: (prev: WorkflowGraphDraft) => WorkflowGraphDraft) => void;
  setPositions: (pos: NodePositionMap) => void;
  onAfterMutate: () => void;
  onToast?: (msg: string) => void;
}) {
  const [savedModules, setSavedModules] = useState<ReusableWorkflowModule[]>(() => loadSavedModules());

  const applyModule = useCallback((mod: ReusableWorkflowModule) => {
    if (!draft) return;
    mutateDraft(prev => {
      let nextNodes = [...prev.nodes];
      for (const spec of mod.nodes) {
        const afterId = nextNodes.some(n => n.id === spec.afterNodeId) ? spec.afterNodeId : 'coding';
        const newNode = {
          ...createCustomNodeTemplate(nextNodes, spec.kind, [afterId]),
          title: spec.title,
          requireHumanApproval: spec.requireHumanApproval,
        };
        nextNodes = nextNodes.map(n => {
          if (n.id !== spec.beforeNodeId) return n;
          const deps = n.dependsOn.filter(d => d !== afterId);
          if (!deps.includes(newNode.id)) deps.push(newNode.id);
          return { ...n, dependsOn: deps };
        });
        const idx = nextNodes.findIndex(n => n.id === spec.beforeNodeId);
        if (idx >= 0) nextNodes.splice(idx, 0, newNode);
        else nextNodes.push(newNode);
      }
      setPositions(computeWorkflowPositions(nextNodes));
      return { ...prev, nodes: nextNodes };
    });
    onAfterMutate();
    onToast?.(`已插入可复用模块「${mod.name}」`);
  }, [draft, mutateDraft, setPositions, onAfterMutate, onToast]);

  const saveCurrentModule = useCallback((name: string) => {
    if (!draft) return;
    const customNodes = draft.nodes.filter(n => n.kind === 'human_gate' || n.kind === 'checkpoint');
    if (!customNodes.length) {
      onToast?.('当前草稿没有自定义门禁/检查点节点可供保存为模块');
      return;
    }
    const defs = customNodes.map(cn => ({
      kind: cn.kind,
      title: cn.title,
      requireHumanApproval: cn.requireHumanApproval,
      afterNodeId: cn.dependsOn[0] || 'coding',
      beforeNodeId: draft.nodes.find(n => n.dependsOn.includes(cn.id))?.id || 'release',
    }));
    const mod: ReusableWorkflowModule = {
      id: `custom-${Date.now()}`,
      name,
      description: `包含 ${defs.length} 个复用节点`,
      inputPort: defs[0].afterNodeId,
      outputPort: defs[defs.length - 1].beforeNodeId,
      nodes: defs,
    };
    const next = [...savedModules, mod];
    setSavedModules(next);
    try { window.localStorage.setItem(SAVED_MODULES_KEY, JSON.stringify(next)); } catch { /* ignore quota */ }
    onToast?.(`已将「${name}」保存到可复用模块库`);
  }, [draft, savedModules, onToast]);

  const deleteModule = useCallback((id: string) => {
    const next = savedModules.filter(m => m.id !== id);
    setSavedModules(next);
    try { window.localStorage.setItem(SAVED_MODULES_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  }, [savedModules]);

  return { savedModules, applyModule, saveCurrentModule, deleteModule };
}

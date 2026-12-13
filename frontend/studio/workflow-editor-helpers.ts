import {
  CodeXml,
  FileInput,
  FileText,
  Flag,
  GitBranch,
  Globe2,
  ListChecks,
  MessagesSquare,
  PackageCheck,
  SearchCheck,
  ShieldCheck,
  TestTube2,
  Wrench,
} from 'lucide-react';
import { topologicalLayers } from '../../lib/agentic/workflow/topology.mjs';
import type {
  WorkflowGraphDraft,
  WorkflowNodeConfig,
  WorkflowNodeKind,
  WorkflowRole,
} from './types';

export const CORE_LOCKED_IDS = new Set(['intake', 'coding', 'release']);
const PRE_CODING_IDS = new Set(['intake', 'meeting', 'spec', 'planning', 'design_review']);
const EXECUTION_IDS = new Set(['coding', 'api_test', 'e2e_test', 'review', 'release']);
const ACCEPTANCE_IDS = new Set(['api_test', 'e2e_test', 'review']);

export const ROLE_OPTIONS: { value: WorkflowRole; label: string }[] = [
  { value: 'product', label: '产品席 (product)' },
  { value: 'architect', label: '架构席 (architect)' },
  { value: 'spec', label: '规格师 (spec)' },
  { value: 'planning', label: 'PM 编排 (planning)' },
  { value: 'coding', label: '编码 Agent (coding)' },
  { value: 'testing', label: '独立测试 (testing)' },
  { value: 'review', label: '独立代码审查 (review)' },
];

export const KIND_OPTIONS: { value: WorkflowNodeKind; label: string }[] = [
  { value: 'stage', label: '标准阶段 (stage)' },
  { value: 'task', label: '工程任务 (task)' },
  { value: 'human_gate', label: '人工审批门禁 (human_gate)' },
  { value: 'checkpoint', label: '检查点 (checkpoint)' },
];

export type PhaseZoneKey = 'pre' | 'dev' | 'verify' | 'custom';

export function phaseZoneOf(nodeId: string): { key: PhaseZoneKey; label: string; hint: string } {
  if (PRE_CODING_IDS.has(nodeId)) return { key: 'pre', label: '需求与设计', hint: '前置阶段 · 须早于编码' };
  if (nodeId === 'coding') return { key: 'dev', label: '开发实现', hint: '核心编码与自测阶段' };
  if (ACCEPTANCE_IDS.has(nodeId) || nodeId === 'release') return { key: 'verify', label: '验收与交付', hint: '独立验证与签发 · 须晚于编码' };
  return { key: 'custom', label: '自定义扩展', hint: '用户编排的门禁或任务' };
}

export function iconForWorkflowNode(node: WorkflowNodeConfig): { icon: typeof FileText; tone: string } {
  if (node.id === 'intake') return { icon: FileInput, tone: 'slate' };
  if (node.id === 'meeting') return { icon: MessagesSquare, tone: 'indigo' };
  if (node.id === 'spec') return { icon: FileText, tone: 'sky' };
  if (node.id === 'planning') return { icon: GitBranch, tone: 'indigo' };
  if (node.id === 'design_review') return { icon: ListChecks, tone: 'amber' };
  if (node.id === 'coding') return { icon: CodeXml, tone: 'blue' };
  if (node.id === 'api_test') return { icon: TestTube2, tone: 'teal' };
  if (node.id === 'e2e_test') return { icon: Globe2, tone: 'emerald' };
  if (node.id === 'review') return { icon: SearchCheck, tone: 'amber' };
  if (node.id === 'release') return { icon: PackageCheck, tone: 'emerald' };
  if (node.kind === 'human_gate') return { icon: ShieldCheck, tone: 'amber' };
  if (node.kind === 'checkpoint') return { icon: Flag, tone: 'teal' };
  return { icon: Wrench, tone: 'violet' };
}

export const WF_NODE_W = 208;
export const WF_NODE_H = 104;

/**
 * Compute phase-grouped, readable auto-layout positions so nodes stay grouped in their
 * real workflow zones (Pre-Design -> Dev -> Verify/Release) at ~90-100% zoom without
 * horizontal squishing.
 */
export function computeWorkflowPositions(
  nodes: WorkflowNodeConfig[],
  serverLayers?: string[][] | undefined,
): Record<string, { x: number; y: number }> {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const topo = topologicalLayers(byId);
  const orderedIds = Array.isArray(serverLayers) && serverLayers.length && topo.cycleNodes.length === 0
    ? serverLayers.flat().filter(id => byId.has(id))
    : (topo.layers.length ? topo.layers.flat() : nodes.map(n => n.id));

  const seen = new Set(orderedIds);
  for (const n of nodes) if (!seen.has(n.id)) orderedIds.push(n.id);

  // Bucket into 3 visual rows/zones matching actual SE execution phases
  const preIds: string[] = [];
  const devIds: string[] = [];
  const verifyIds: string[] = [];
  for (const id of orderedIds) {
    const z = phaseZoneOf(id).key;
    if (z === 'pre') preIds.push(id);
    else if (z === 'verify') verifyIds.push(id);
    else devIds.push(id);
  }

  const colStep = 256;
  const subRowStep = 128;
  const zoneGap = 72;
  const map: Record<string, { x: number; y: number }> = {};

  let cursorY = 48;
  const placeZone = (ids: string[], colsPerRow: number) => {
    if (!ids.length) return;
    ids.forEach((id, idx) => {
      const r = Math.floor(idx / colsPerRow);
      const c = idx % colsPerRow;
      map[id] = { x: 28 + c * colStep, y: cursorY + r * subRowStep };
    });
    const rows = Math.ceil(ids.length / colsPerRow);
    cursorY += rows * subRowStep + zoneGap;
  };

  placeZone(preIds, 3);
  placeZone(devIds, 3);
  placeZone(verifyIds, 3);

  return map;
}

export type LiveCheckIssue = {
  id: string;
  level: 'error' | 'warning';
  nodeId: string | null;
  message: string;
};

export function runClientLiveChecks(draft: WorkflowGraphDraft): LiveCheckIssue[] {
  const issues: LiveCheckIssue[] = [];
  const byId = new Map(draft.nodes.map(n => [n.id, n]));
  const { layers, cycleNodes } = topologicalLayers(byId);

  if (cycleNodes.length > 0) {
    issues.push({
      id: 'live-cycle',
      level: 'error',
      nodeId: cycleNodes[0] ?? null,
      message: `存在循环依赖：${cycleNodes.join(' → ')}`,
    });
  }

  for (const node of draft.nodes) {
    if (!node.title.trim()) {
      issues.push({ id: `live-title-${node.id}`, level: 'error', nodeId: node.id, message: `节点「${node.id}」名称不能为空` });
    }
    for (const dep of node.dependsOn) {
      if (!byId.has(dep)) {
        issues.push({ id: `live-dep-${node.id}-${dep}`, level: 'error', nodeId: node.id, message: `节点「${node.id}」依赖不存在的节点「${dep}」` });
      }
    }
  }

  if (draft.executionMode === 'greenfield' && cycleNodes.length === 0) {
    const layerOf = new Map<string, number>();
    layers.forEach((l, idx) => l.forEach(id => layerOf.set(id, idx)));
    const codingLayer = layerOf.get('coding');
    const releaseLayer = layerOf.get('release');

    if (codingLayer !== undefined) {
      for (const preId of PRE_CODING_IDS) {
        const n = byId.get(preId);
        if (!n || !n.enabled) continue;
        const l = layerOf.get(preId);
        if (n.dependsOn.some(d => EXECUTION_IDS.has(d)) || (l !== undefined && l >= codingLayer)) {
          issues.push({
            id: `live-pre-${preId}`,
            level: 'error',
            nodeId: preId,
            message: `绿地模式要求前置阶段「${n.title || preId}」必须排在「coding」之前`,
          });
        }
      }
      for (const accId of ACCEPTANCE_IDS) {
        const n = byId.get(accId);
        if (!n || !n.enabled) continue;
        const l = layerOf.get(accId);
        if (l !== undefined && l <= codingLayer) {
          issues.push({
            id: `live-acc-${accId}`,
            level: 'error',
            nodeId: accId,
            message: `绿地模式要求验收阶段「${n.title || accId}」必须排在「coding」之后`,
          });
        }
        if (releaseLayer !== undefined && l !== undefined && releaseLayer <= l) {
          issues.push({
            id: `live-rel-${accId}`,
            level: 'error',
            nodeId: 'release',
            message: `「release」必须位于「${n.title || accId}」之后`,
          });
        }
      }
      if (releaseLayer !== undefined && releaseLayer <= codingLayer) {
        issues.push({
          id: 'live-rel-coding',
          level: 'error',
          nodeId: 'release',
          message: '绿地模式要求「release」必须排在「coding」之后',
        });
      }
    }
  }

  return issues;
}

export function createCustomNodeTemplate(
  nodes: WorkflowNodeConfig[],
  kind: WorkflowNodeKind,
  dependsOn: string[],
): WorkflowNodeConfig {
  const existingNums = nodes
    .map(n => /^CUSTOM-(\d+)$/.exec(n.id)?.[1])
    .filter((v): v is string => Boolean(v))
    .map(Number);
  const nextNum = existingNums.length ? Math.max(...existingNums) + 1 : 1;
  const id = `CUSTOM-${String(nextNum).padStart(2, '0')}`;

  if (kind === 'human_gate') {
    return {
      id,
      kind: 'human_gate',
      title: `人工审批门禁 ${nextNum}`,
      enabled: true,
      assignedRole: 'review',
      requireHumanApproval: true,
      dependsOn,
      writePaths: [],
      maxRetries: 1,
    };
  }
  if (kind === 'checkpoint') {
    return {
      id,
      kind: 'checkpoint',
      title: `质量检查点 ${nextNum}`,
      enabled: true,
      assignedRole: 'testing',
      requireHumanApproval: false,
      dependsOn,
      writePaths: [],
      maxRetries: 1,
    };
  }
  return {
    id,
    kind: 'task',
    title: `自定义任务 ${nextNum}`,
    enabled: true,
    assignedRole: 'coding',
    requireHumanApproval: false,
    dependsOn,
    writePaths: [],
    maxRetries: 2,
  };
}

export function applyPresetToDraft(
  draft: WorkflowGraphDraft,
  preset: 'standard' | 'fast' | 'strict_gates',
): WorkflowGraphDraft {
  const optionalFastSkip = new Set(['meeting', 'planning', 'design_review']);
  const strictGateIds = new Set(['meeting', 'design_review', 'review']);

  const nodes = draft.nodes.map(n => {
    if (preset === 'standard') {
      return {
        ...n,
        enabled: draft.executionMode === 'brownfield' && n.id === 'e2e_test' ? false : true,
        requireHumanApproval: n.id === 'meeting',
      };
    }
    if (preset === 'fast') {
      return {
        ...n,
        enabled: CORE_LOCKED_IDS.has(n.id) ? true : (optionalFastSkip.has(n.id) ? false : (draft.executionMode === 'brownfield' && n.id === 'e2e_test' ? false : true)),
        requireHumanApproval: false,
      };
    }
    return {
      ...n,
      enabled: draft.executionMode === 'brownfield' && n.id === 'e2e_test' ? false : true,
      requireHumanApproval: strictGateIds.has(n.id),
    };
  });
  return { ...draft, nodes };
}

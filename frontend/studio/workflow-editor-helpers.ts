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
  ExecutionMode,
  RunRecord,
  WorkflowGraphDraft,
  WorkflowNodeConfig,
  WorkflowNodeKind,
  WorkflowRole,
  WorkflowValidationIssue,
  WorkflowValidationReport,
} from './types';

export const CORE_LOCKED_IDS = new Set(['intake', 'coding', 'release']);
export const BUILTIN_STAGE_IDS = new Set([
  'intake', 'meeting', 'spec', 'planning', 'design_review',
  'coding', 'api_test', 'e2e_test', 'review', 'release',
]);
const GREENFIELD_REQUIRED_IDS = new Set(['intake', 'spec', 'coding', 'api_test', 'e2e_test', 'review', 'release']);
const PRE_CODING_IDS = new Set(['intake', 'meeting', 'spec', 'planning', 'design_review']);
const EXECUTION_IDS = new Set(['coding', 'api_test', 'e2e_test', 'review', 'release']);
const ACCEPTANCE_IDS = new Set(['api_test', 'e2e_test', 'review']);

export function isNodeRequiredForMode(nodeId: string, mode: ExecutionMode): boolean {
  return mode === 'brownfield' ? CORE_LOCKED_IDS.has(nodeId) : GREENFIELD_REQUIRED_IDS.has(nodeId);
}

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
  { value: 'human_gate', label: '人工审批门禁 (human_gate)' },
  { value: 'checkpoint', label: '检查点 (仅存量 coding 后可执行)' },
  { value: 'task', label: '自定义任务 (暂未绑定执行器)' },
];

export type RunWorkflowVersionSummary = {
  kind: 'locked_version' | 'template' | 'preview';
  tag: string;
  modeLabel: string;
  summary: string;
};

export function describeRunWorkflowVersion(run: RunRecord | null): RunWorkflowVersionSummary {
  if (!run) {
    return {
      kind: 'preview',
      tag: '未运行 · 流程预览',
      modeLabel: '标准 10 节点',
      summary: '当前尚未启动运行，仅展示标准流程预览；修改流程请前往「工作流配置」编辑草稿并锁版。',
    };
  }
  const mode = run.executionMode ?? run.workflowGraph?.executionMode ?? 'greenfield';
  const modeLabel = mode === 'brownfield' ? '存量改造' : '绿地新建';
  if (run.workflowVersionTag) {
    return {
      kind: 'locked_version',
      tag: `执行版本 ${run.workflowVersionTag}`,
      modeLabel,
      summary: `当前运行已锁定执行版本 ${run.workflowVersionTag}（${modeLabel}只读快照），编辑项目草稿不会修改本次运行。`,
    };
  }
  const tpl = (run.workflowTemplate ?? run.automaticDelivery?.workflowTemplate) === 'fast' ? '快速模板' : '标准模板';
  return {
    kind: 'template',
    tag: `运行快照 · ${tpl}`,
    modeLabel,
    summary: `当前运行按 ${tpl}（${modeLabel}）执行，与项目工作流草稿相互独立。`,
  };
}

export type NodeExecutionSupport = {
  executable: 'full' | 'partial' | 'unsupported' | 'ignored';
  label: string;
  detail: string;
};

function isReachableNode(nodes: WorkflowNodeConfig[], fromId: string, targetId: string): boolean {
  if (fromId === targetId) return true;
  const children = new Map<string, string[]>();
  for (const n of nodes) children.set(n.id, []);
  for (const n of nodes) {
    for (const dep of n.dependsOn || []) {
      if (children.has(dep)) children.get(dep)!.push(n.id);
    }
  }
  const seen = new Set<string>([fromId]);
  const queue = [fromId];
  for (let i = 0; i < queue.length; i += 1) {
    for (const next of children.get(queue[i]) ?? []) {
      if (next === targetId) return true;
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

export function describeNodeExecutionSupport(
  node: WorkflowNodeConfig,
  executionMode: ExecutionMode,
  allNodes: WorkflowNodeConfig[],
): NodeExecutionSupport {
  const isBuiltin = BUILTIN_STAGE_IDS.has(node.id);
  if (executionMode === 'greenfield') {
    if (!isBuiltin) {
      if (node.kind === 'human_gate') {
        if (!node.requireHumanApproval) {
          return {
            executable: 'unsupported',
            label: '须开启人工审批',
            detail: '自定义人工门禁必须开启 requireHumanApproval，不能作为空门禁放行。',
          };
        }
        const onChain = isReachableNode(allNodes, 'intake', node.id) && isReachableNode(allNodes, node.id, 'release');
        const beforeCoding = isReachableNode(allNodes, node.id, 'coding') && !isReachableNode(allNodes, 'coding', node.id);
        const afterCodingBeforeApi = isReachableNode(allNodes, 'coding', node.id) && isReachableNode(allNodes, node.id, 'api_test');
        const afterReviewBeforeRelease = isReachableNode(allNodes, 'review', node.id) && isReachableNode(allNodes, node.id, 'release');
        if (onChain && (beforeCoding || afterCodingBeforeApi || afterReviewBeforeRelease)) {
          return {
            executable: 'full',
            label: '绿地人工门禁可执行',
            detail: '已串联在受支持的绿地停靠槽位，运行时到达此节点将暂停并等待人工审批决策。',
          };
        }
        return {
          executable: 'unsupported',
          label: '门禁位置受限',
          detail: '绿地模式仅支持将自定义人工门禁串联在编码前链路、coding→api_test 之间或 review→release 之间，不支持插入验收段内或游离于主链路之外。',
        };
      }
      return {
        executable: 'unsupported',
        label: '绿地模式不支持',
        detail: `绿地运行器未绑定自定义「${node.kind}」执行处理器，服务端校验将拒绝锁版；请改用人工审批门禁（human_gate）或切换至存量仓库模式。`,
      };
    }
    if (ACCEPTANCE_IDS.has(node.id)) {
      return {
        executable: 'partial',
        label: '绿地固定验收序列',
        detail: '绿地模式中接口测试、端到端与代码审查为必选验收闭环，由统一验收处理器按固定顺序执行（HTTP → 浏览器 → 代码审查）。',
      };
    }
    return {
      executable: 'full',
      label: isNodeRequiredForMode(node.id, 'greenfield') ? '绿地核心必选' : '绿地可选调度',
      detail: node.id === 'meeting'
        ? '绿地引擎按拓扑调度，支持开启/关闭及 PRD 人工确认门禁。'
        : isNodeRequiredForMode(node.id, 'greenfield')
          ? '绿地引擎核心必选阶段，固定绑定内置角色并按拓扑执行。'
          : '绿地引擎支持启用或跳过该前置阶段，并按前置依赖拓扑排序。',
    };
  }

  // Brownfield mode
  if (node.id === 'e2e_test') {
    return {
      executable: node.enabled ? 'unsupported' : 'partial',
      label: node.enabled ? '存量不支持独立 E2E' : '已按存量模式关闭',
      detail: '存量仓库未配置独立浏览器执行器；启用 e2e_test 会在运行时报错，请在目标仓库测试命令中运行端到端测试。',
    };
  }
  if (isBuiltin) {
    return {
      executable: 'full',
      label: node.id === 'api_test' ? '执行仓库自带测试' : '存量状态机可执行',
      detail: node.id === 'api_test'
        ? '存量模式执行目标仓库自带的测试命令并归档测试日志。'
        : '存量状态机完整支持该内置阶段及人工审批门禁。',
    };
  }
  if (node.kind === 'human_gate') {
    return {
      executable: 'full',
      label: '存量人工门禁可执行',
      detail: '存量状态机到达此节点后会暂停运行（awaiting_human），等待人工批准、修订或驳回。',
    };
  }
  if (node.kind === 'checkpoint') {
    const afterCoding = isReachableNode(allNodes, 'coding', node.id);
    return afterCoding
      ? {
        executable: 'full',
        label: '存量检查点可执行',
        detail: '位于 coding 之后，会在隔离 Worktree 中创建真实 Git 检查点标签供回滚。',
      }
      : {
        executable: 'unsupported',
        label: '须排在 coding 之后',
        detail: '检查点依赖 coding 创建的隔离 Worktree；排在 coding 之前或并行会在运行时失败。',
      };
  }
  return {
    executable: 'unsupported',
    label: '未绑定执行处理器',
    detail: `后端状态机尚未为自定义节点（kind=${node.kind}）绑定执行处理器，运行时会按 fail-closed 报错失败，不会伪造通过。`,
  };
}

export type DraftExecutableScopeSummary = {
  modeTitle: string;
  summary: string;
  unsupportedNodeIds: string[];
  ignoredNodeIds: string[];
};

export function summarizeDraftExecutableScope(draft: WorkflowGraphDraft): DraftExecutableScopeSummary {
  const unsupportedNodeIds: string[] = [];
  const ignoredNodeIds: string[] = [];
  for (const node of draft.nodes) {
    if (!node.enabled) continue;
    const support = describeNodeExecutionSupport(node, draft.executionMode, draft.nodes);
    if (support.executable === 'unsupported') unsupportedNodeIds.push(node.id);
    else if (support.executable === 'ignored') ignoredNodeIds.push(node.id);
  }
  if (draft.executionMode === 'greenfield') {
    return {
      modeTitle: '绿地新建可执行范围',
      summary: '可执行内置 10 阶段（intake/spec/coding/api_test/e2e_test/review/release 必选，验收段固定按 HTTP → 浏览器 → 代码审查执行）及串联在编码前 / coding→api_test / review→release 的自定义人工门禁（human_gate）；自定义 task/checkpoint 无执行器。',
      unsupportedNodeIds,
      ignoredNodeIds,
    };
  }
  return {
    modeTitle: '存量改造可执行范围',
    summary: '可执行内置阶段（不含独立 e2e_test）、自定义人工门禁（human_gate）及位于 coding 之后的检查点（checkpoint）；自定义工程任务（task）暂未绑定执行器，运行会直接失败。',
    unsupportedNodeIds,
    ignoredNodeIds,
  };
}

function normalizePathPrefix(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\/+/u, '')
    .replace(/\*+/gu, '')
    .replace(/\/+$/u, '');
}

function pathsOverlap(a: string, b: string): boolean {
  const pa = normalizePathPrefix(a);
  const pb = normalizePathPrefix(b);
  if (!pa || !pb) return false;
  return pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`);
}

export type ParsedWorkflowApiError = {
  message: string;
  validation: WorkflowValidationReport | null;
  status: number | null;
};

function isValidationReport(val: unknown): val is WorkflowValidationReport {
  return Boolean(val && typeof val === 'object' && Array.isArray((val as WorkflowValidationReport).issues));
}

export function describeWorkflowApiError(actionLabel: string, err: unknown): ParsedWorkflowApiError {
  const rec = (err && typeof err === 'object') ? (err as Record<string, unknown>) : null;
  const status = typeof rec?.status === 'number' ? rec.status : null;
  const payload = (rec?.payload && typeof rec.payload === 'object' && !Array.isArray(rec.payload))
    ? (rec.payload as Record<string, unknown>)
    : null;
  const validation = isValidationReport(payload?.validation) ? payload!.validation : null;

  const rawMsg = err instanceof Error
    ? err.message
    : (typeof rec?.message === 'string' ? rec.message : (typeof err === 'string' ? err : ''));
  const payloadDetail = typeof payload?.detail === 'string' && payload.detail.trim()
    ? payload.detail.trim()
    : (typeof payload?.reason === 'string' && payload.reason.trim() ? payload.reason.trim() : '');

  const issueSummaries: string[] = [];
  const issueSource: WorkflowValidationIssue[] = validation?.issues
    ?? (Array.isArray(payload?.issues) ? (payload!.issues as WorkflowValidationIssue[]) : []);
  for (const item of issueSource) {
    if (item && typeof item === 'object' && item.level === 'error' && typeof item.message === 'string') {
      issueSummaries.push(item.nodeId ? `[${item.nodeId}] ${item.message}` : item.message);
    }
  }

  const statusTag = status === 0
    ? '网络连接失败'
    : (status != null && status >= 400 ? `HTTP ${status}` : '');
  const baseReason = rawMsg.trim() || payloadDetail || '未知错误';
  const parts = [statusTag ? `${actionLabel}（${statusTag}）：${baseReason}` : `${actionLabel}：${baseReason}`];
  if (payloadDetail && !baseReason.includes(payloadDetail)) parts.push(`原因：${payloadDetail}`);
  if (issueSummaries.length > 0) {
    const preview = issueSummaries.slice(0, 3).join('；');
    const more = issueSummaries.length > 3 ? ` 等共 ${issueSummaries.length} 项` : '';
    parts.push(`阻断明细：${preview}${more}`);
  }
  return {
    message: parts.join(' '),
    validation,
    status,
  };
}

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
export const WF_CODING_STAGED_W = 720;
export const WF_CODING_STAGED_H = 172;

export function nodeDimensionsFor(
  nodeId: string,
  executionMode: ExecutionMode = 'greenfield',
): { width: number; height: number } {
  if (nodeId === 'coding' && executionMode === 'greenfield') {
    return { width: WF_CODING_STAGED_W, height: WF_CODING_STAGED_H };
  }
  return { width: WF_NODE_W, height: WF_NODE_H };
}

/**
 * Compute phase-grouped, readable auto-layout positions so nodes stay grouped in their
 * real workflow zones (Pre-Design -> Staged MVP/Branch Dev -> Verify/Release) at ~90-100%
 * zoom without horizontal squishing.
 */
export function computeWorkflowPositions(
  nodes: WorkflowNodeConfig[],
  serverLayers?: string[][] | undefined,
  executionMode: ExecutionMode = 'greenfield',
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
  if (devIds.length) {
    if (executionMode === 'greenfield' && devIds.includes('coding')) {
      map.coding = { x: 28, y: cursorY };
      cursorY += WF_CODING_STAGED_H + 26;
      const extras = devIds.filter(id => id !== 'coding');
      if (extras.length) {
        extras.forEach((id, idx) => {
          const r = Math.floor(idx / 3);
          const c = idx % 3;
          map[id] = { x: 28 + c * colStep, y: cursorY + r * subRowStep };
        });
        cursorY += Math.ceil(extras.length / 3) * subRowStep + zoneGap;
      } else {
        cursorY += zoneGap - 26;
      }
    } else {
      placeZone(devIds, 3);
    }
  }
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
  const nodes = Array.isArray(draft.nodes) ? draft.nodes : [];
  const byId = new Map(nodes.map(n => [n.id, n]));
  const { layers, cycleNodes } = topologicalLayers(byId);

  if (draft.maxReworkRounds !== undefined && (!Number.isInteger(draft.maxReworkRounds) || draft.maxReworkRounds < 1 || draft.maxReworkRounds > 5)) {
    issues.push({
      id: 'live-rework-bounds',
      level: 'error',
      nodeId: null,
      message: `全局返工轮次上限（${draft.maxReworkRounds}）必须在 1~5 之间`,
    });
  }

  if (cycleNodes.length > 0) {
    issues.push({
      id: 'live-cycle',
      level: 'error',
      nodeId: cycleNodes[0] ?? null,
      message: `存在循环依赖：${cycleNodes.join(' → ')}`,
    });
  }

  const requiredIds = draft.executionMode === 'brownfield' ? CORE_LOCKED_IDS : GREENFIELD_REQUIRED_IDS;
  for (const reqId of requiredIds) {
    const n = byId.get(reqId);
    if (!n) {
      issues.push({ id: `live-req-missing-${reqId}`, level: 'error', nodeId: reqId, message: `缺少当前模式必选阶段「${reqId}」` });
    } else if (n.enabled === false) {
      issues.push({ id: `live-req-disabled-${reqId}`, level: 'error', nodeId: reqId, message: `当前模式不允许禁用必选阶段「${reqId}」` });
    }
  }

  if (draft.executionMode === 'brownfield' && !String(draft.targetRepoPath || '').trim()) {
    issues.push({
      id: 'live-brownfield-repo',
      level: 'error',
      nodeId: 'coding',
      message: '存量改造模式必须填写并检测本地 Git 仓库路径（targetRepoPath）',
    });
  }

  for (const node of nodes) {
    if (!String(node.title || '').trim()) {
      issues.push({ id: `live-title-${node.id}`, level: 'error', nodeId: node.id, message: `节点「${node.id}」名称不能为空` });
    }
    for (const dep of node.dependsOn || []) {
      if (dep === node.id) {
        issues.push({ id: `live-self-${node.id}`, level: 'error', nodeId: node.id, message: `节点「${node.id}」不能依赖自身` });
      } else if (!byId.has(dep)) {
        issues.push({ id: `live-dep-${node.id}-${dep}`, level: 'error', nodeId: node.id, message: `节点「${node.id}」依赖不存在的节点「${dep}」` });
      }
    }
  }

  if (cycleNodes.length === 0 && byId.has('intake') && byId.has('release') && !isReachableNode(nodes, 'intake', 'release')) {
    issues.push({
      id: 'live-reach-release',
      level: 'error',
      nodeId: 'release',
      message: '终点阶段「release」无法从起点「intake」沿依赖链到达',
    });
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

  // Layer 3 conflict pre-check: overlapping writePaths across parallel nodes in the same layer
  if (cycleNodes.length === 0) {
    for (const layerIds of layers) {
      const activeInLayer = layerIds
        .map(id => byId.get(id))
        .filter((n): n is WorkflowNodeConfig => Boolean(n && n.enabled !== false && n.writePaths && n.writePaths.length > 0));
      for (let i = 0; i < activeInLayer.length; i += 1) {
        for (let j = i + 1; j < activeInLayer.length; j += 1) {
          const a = activeInLayer[i];
          const b = activeInLayer[j];
          for (const pa of a.writePaths || []) {
            for (const pb of b.writePaths || []) {
              if (pathsOverlap(pa, pb)) {
                issues.push({
                  id: `live-conflict-${a.id}-${b.id}-${pa}`,
                  level: 'error',
                  nodeId: b.id,
                  message: `同层并行节点「${a.id}」与「${b.id}」写入路径冲突（${pa} ↔ ${pb}）`,
                });
              }
            }
          }
        }
      }
    }
  }

  // Honest executable scope warnings (non-blocking warnings so we don't invent extra lock restrictions)
  for (const node of nodes) {
    if (!node.enabled) continue;
    const support = describeNodeExecutionSupport(node, draft.executionMode, nodes);
    if (support.executable === 'ignored' || support.executable === 'unsupported') {
      issues.push({
        id: `live-scope-${node.id}`,
        level: 'warning',
        nodeId: node.id,
        message: `${support.label}：${support.detail}`,
      });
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
  preset: 'standard' | 'fast' | 'strict_gates' | 'staged_mvp',
): WorkflowGraphDraft {
  const optionalFastSkip = new Set(['meeting', 'planning', 'design_review']);
  const strictGateIds = new Set(['meeting', 'design_review', 'review']);

  const nodes = draft.nodes.map(n => {
    if (preset === 'staged_mvp') {
      return {
        ...n,
        title: n.id === 'coding' ? 'MVP 基线 → 切分支分阶段并行研发' : n.title,
        enabled: draft.executionMode === 'brownfield' && n.id === 'e2e_test' ? false : true,
        requireHumanApproval: n.id === 'meeting' && draft.executionMode !== 'brownfield',
      };
    }
    if (preset === 'standard') {
      return {
        ...n,
        enabled: draft.executionMode === 'brownfield' && n.id === 'e2e_test' ? false : true,
        requireHumanApproval: n.id === 'meeting' && draft.executionMode !== 'brownfield',
      };
    }
    if (preset === 'fast') {
      return {
        ...n,
        enabled: isNodeRequiredForMode(n.id, draft.executionMode)
          ? true
          : (optionalFastSkip.has(n.id) ? false : (draft.executionMode === 'brownfield' && n.id === 'e2e_test' ? false : true)),
        requireHumanApproval: false,
      };
    }
    return {
      ...n,
      enabled: draft.executionMode === 'brownfield' && n.id === 'e2e_test' ? false : true,
      requireHumanApproval: strictGateIds.has(n.id),
    };
  });
  return { ...draft, ...(preset === 'staged_mvp' ? { enableCrossCritique: true } : {}), nodes };
}

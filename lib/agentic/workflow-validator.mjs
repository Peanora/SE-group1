import { topologicalLayers } from './workflow/topology.mjs';
import {
  PIPELINE_NODE_SPECS,
  PRE_CODING_NODE_IDS,
  VERIFICATION_NODE_IDS,
  EXECUTION_NODE_IDS,
  getNodeSpec,
  isNodeRequiredInMode,
  requiredPredecessorsFor,
} from './workflow/node-registry.mjs';
import {
  buildGreenfieldExecutionPlan,
  validateGreenfieldExecutionContract,
} from './workflow/greenfield-compiler.mjs';
import { createHash } from 'node:crypto';
import {
  CONTRACT_VERSION,
  EXECUTION_MODES,
  WORKFLOW_NODE_KINDS,
  WORKFLOW_PRESETS,
  WORKFLOW_ROLES,
  createDefaultWorkflowGraphDraft,
} from '../core/contracts.mjs';

const VALID_MODES = new Set(EXECUTION_MODES);
const VALID_KINDS = new Set(WORKFLOW_NODE_KINDS);
const VALID_ROLES = new Set(WORKFLOW_ROLES);
const GREENFIELD_PRE_CODING_IDS = PRE_CODING_NODE_IDS;
const GREENFIELD_ACCEPTANCE_IDS = VERIFICATION_NODE_IDS;
const GREENFIELD_EXECUTION_IDS = new Set(EXECUTION_NODE_IDS);

function makeIssue(level, layer, message, suggestion, nodeId = null, idx = 0) {
  return {
    id: `wfv-${layer}-${idx + 1}`,
    level,
    layer,
    nodeId,
    message,
    suggestion,
  };
}

function normalizePathPrefix(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\/+/u, '')
    .replace(/\*+/gu, '')
    .replace(/\/+$/u, '');
}

function pathsOverlap(a, b) {
  const pa = normalizePathPrefix(a);
  const pb = normalizePathPrefix(b);
  if (!pa || !pb) return false;
  return pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`);
}

export function hashWorkflowGraph(draft) {
  return createHash('sha256').update(JSON.stringify(draft), 'utf8').digest('hex');
}

function normalizeNodeEstimate(estimate) {
  if (!estimate || typeof estimate !== 'object') return undefined;
  return {
    optimisticHours: Number(estimate.optimisticHours),
    mostLikelyHours: Number(estimate.mostLikelyHours),
    pessimisticHours: Number(estimate.pessimisticHours),
    storyPoints: Number(estimate.storyPoints ?? 2),
  };
}

function normalizeStringList(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map(v => String(v || '').trim()).filter(Boolean))];
}

function normalizeNodeItem(item, idx) {
  const id = String(item.id || `node-${idx + 1}`).trim();
  const builtinSpec = getNodeSpec(id);
  const estimate = normalizeNodeEstimate(item.estimate);
  const retries = Number(item.maxRetries);
  return {
    id,
    kind: VALID_KINDS.has(item.kind) ? item.kind : (builtinSpec ? 'stage' : 'task'),
    title: String(item.title ?? '').trim(),
    enabled: item.enabled !== false,
    assignedRole: VALID_ROLES.has(item.assignedRole) ? item.assignedRole : (builtinSpec?.defaultRole ?? 'coding'),
    requireHumanApproval: Boolean(item.requireHumanApproval),
    dependsOn: normalizeStringList(item.dependsOn),
    writePaths: normalizeStringList(item.writePaths),
    maxRetries: Number.isFinite(retries) ? Math.max(1, Math.min(5, Math.round(retries))) : 2,
    ...(estimate ? { estimate } : {}),
  };
}

const optTrimmed = value => (value ? String(value).trim() : null);

function resolveNormalizedNodes(inputNodes, fallbackNodes) {
  const rawNodes = Array.isArray(inputNodes) && inputNodes.length ? inputNodes : fallbackNodes;
  return rawNodes.filter(item => item && typeof item === 'object').map(normalizeNodeItem);
}

function resolveOptionalDraftMeta(input) {
  const out = {};
  const meetingMode = optTrimmed(input.meetingMode);
  if (meetingMode) out.meetingMode = meetingMode;
  if (WORKFLOW_PRESETS.includes(input.workflowPreset)) out.workflowPreset = input.workflowPreset;
  return out;
}

export function normalizeWorkflowGraphDraft(input, projectId = '') {
  const src = input && typeof input === 'object' ? input : null;
  const executionMode = src && VALID_MODES.has(src.executionMode) ? src.executionMode : 'greenfield';
  const resolvedProjectId = String((src && src.projectId) || projectId || '');
  const base = createDefaultWorkflowGraphDraft({
    projectId: resolvedProjectId,
    executionMode,
    targetRepoPath: src ? src.targetRepoPath : null,
    sourceCommit: src ? src.sourceCommit : null,
  });
  if (!src) return base;

  const rawRework = Number(src.maxReworkRounds);
  return {
    contractVersion: CONTRACT_VERSION,
    projectId: resolvedProjectId,
    baseVersionTag: optTrimmed(src.baseVersionTag),
    executionMode,
    ...resolveOptionalDraftMeta(src),
    targetRepoPath: optTrimmed(src.targetRepoPath),
    sourceCommit: optTrimmed(src.sourceCommit),
    enableCrossCritique: src.enableCrossCritique !== false,
    maxReworkRounds: Number.isFinite(rawRework) ? Math.round(rawRework) : 3,
    ...(executionMode === 'brownfield' && src.continuousRework === true ? { continuousRework: true } : {}),
    nodes: resolveNormalizedNodes(src.nodes, base.nodes),
  };
}

function indexWorkflowNodes(nodes, push) {
  const byId = new Map();
  for (const node of nodes) {
    const id = String(node?.id || '').trim();
    if (!id) {
      push('error', 'structure', '存在缺少 ID 的节点。', '为每个节点指定唯一非空 ID。');
      continue;
    }
    if (byId.has(id)) {
      push('error', 'structure', `节点 ID「${id}」重复。`, '移除重复节点或修改其唯一 ID。', id);
      continue;
    }
    byId.set(id, node);
  }
  return byId;
}

function validateCoreNodesAndEdges(byId, executionMode, push) {
  const mode = executionMode === 'brownfield' ? 'brownfield' : 'greenfield';
  for (const spec of PIPELINE_NODE_SPECS) {
    if (!isNodeRequiredInMode(spec.id, mode)) continue;
    const core = byId.get(spec.id);
    if (!core) {
      push('error', 'structure', `缺少核心必选阶段节点「${spec.id}」。`, `保留核心节点 ${spec.id} 以确保研发与交付闭环。`, spec.id);
    } else if (core.enabled === false) {
      push('error', 'structure', `核心必选阶段「${spec.id}」不允许禁用。`, `重新启用节点 ${spec.id}。`, spec.id);
    }
  }
  for (const node of byId.values()) {
    for (const dep of node.dependsOn || []) {
      if (dep === node.id) {
        push('error', 'structure', `节点「${node.id}」不能依赖自身。`, '移除自环依赖边。', node.id);
      } else if (!byId.has(dep)) {
        push('error', 'structure', `节点「${node.id}」依赖了不存在的上游节点「${dep}」。`, `修正或删除对 ${dep} 的依赖连线。`, node.id);
      }
    }
  }
}

function computeTopologicalLayers(byId, push) {
  const { layers, children, cycleNodes } = topologicalLayers(byId);
  if (cycleNodes.length) {
    push(
      'error',
      'structure',
      `工作流 DAG 存在循环依赖（涉及节点：${cycleNodes.join(', ')}）。`,
      '断开环路中的依赖边，返工循环由受控返工预算机制管理。',
      cycleNodes[0] || null,
    );
  }
  return { layers, children, hasCycle: cycleNodes.length > 0 };
}

function validateIntakeReachability(byId, children, push) {
  if (!byId.has('intake') || !byId.has('release')) return;
  const seen = new Set(['intake']);
  const queue = ['intake'];
  while (queue.length) {
    const cur = queue.shift();
    for (const nxt of children.get(cur) || []) {
      if (!seen.has(nxt)) {
        seen.add(nxt);
        queue.push(nxt);
      }
    }
  }
  if (!seen.has('release')) {
    push('error', 'structure', '终点阶段「release」无法从起点「intake」沿依赖链到达。', '补齐中间阶段的依赖连接。', 'release');
  }
}

function validateNodeContract(node, push) {
  if (!String(node.title || '').trim()) {
    push('error', 'contract', `节点「${node.id}」标题为空。`, '填写清晰的中文节点标题。', node.id);
  }
  if (!VALID_KINDS.has(node.kind)) {
    push('error', 'contract', `节点「${node.id}」类型「${node.kind}」无效。`, '使用 stage/task/human_gate/checkpoint。', node.id);
  }
  if (!VALID_ROLES.has(node.assignedRole)) {
    push('error', 'contract', `节点「${node.id}」角色「${node.assignedRole}」无效。`, '分配合法的 Agent 角色。', node.id);
  }
  if (node.estimate) {
    const { optimisticHours: o, mostLikelyHours: m, pessimisticHours: p } = node.estimate;
    if (!Number.isFinite(o) || !Number.isFinite(m) || !Number.isFinite(p) || o <= 0 || o > m || m > p) {
      push('error', 'contract', `节点「${node.id}」PERT 估算非法（需满足 0 < O <= M <= P）。`, '修正该节点的 O/M/P 工时估算。', node.id);
    }
  }
  if (node.enabled === false && node.requireHumanApproval) {
    push('warning', 'contract', `节点「${node.id}」已禁用，其人工审批门禁不会生效。`, '如需人工审批请重新启用该节点。', node.id);
  }
}

function validatePreCodingBeforeCoding(byId, layerIndex, codingLayer, push) {
  if (codingLayer === undefined) return;
  for (const preId of GREENFIELD_PRE_CODING_IDS) {
    const node = byId.get(preId);
    if (!node || node.enabled === false) continue;
    const preLayer = layerIndex.get(preId);
    const dependsOnExec = (node.dependsOn || []).some(dep => GREENFIELD_EXECUTION_IDS.has(dep));
    if (dependsOnExec || (preLayer !== undefined && preLayer >= codingLayer)) {
      push(
        'error',
        'contract',
        `绿地模式中前置阶段「${preId}」必须排在「coding」之前，不支持跨阶段将前置节点置于编码之后或与编码并行。`,
        `调整 ${preId} 与 coding 的 dependsOn 连线，使前置阶段严格早于 coding 执行。`,
        preId,
      );
    }
  }
}

function validateExecutionStageOrder(byId, layerIndex, codingLayer, push) {
  const releaseLayer = layerIndex.get('release');
  for (const accId of GREENFIELD_ACCEPTANCE_IDS) {
    const node = byId.get(accId);
    if (!node || node.enabled === false) continue;
    const accLayer = layerIndex.get(accId);
    if (codingLayer !== undefined && accLayer !== undefined && accLayer <= codingLayer) {
      push('error', 'contract', `绿地模式中验收阶段「${accId}」必须排在「coding」之后。`, `确保 ${accId} 位于 coding 之后。`, accId);
    }
    if (releaseLayer !== undefined && accLayer !== undefined && releaseLayer <= accLayer) {
      push('error', 'contract', `绿地模式中「release」必须排在「${accId}」之后。`, '确保 release 位于执行闭环末尾。', 'release');
    }
  }
  if (releaseLayer !== undefined && codingLayer !== undefined && releaseLayer <= codingLayer) {
    push('error', 'contract', '绿地模式中「release」必须排在「coding」之后。', '确保 release 位于执行闭环末尾。', 'release');
  }
}

function isReachable(children, fromId, targetId) {
  if (fromId === targetId) return true;
  const seen = new Set([fromId]);
  const queue = [fromId];
  while (queue.length) {
    const cur = queue.shift();
    for (const nxt of children.get(cur) || []) {
      if (nxt === targetId) return true;
      if (!seen.has(nxt)) {
        seen.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return false;
}

function checkNodeRequiredPredecessors(node, mode, byId, children, push) {
  for (const reqId of requiredPredecessorsFor(node.id, mode)) {
    const reqNode = byId.get(reqId);
    if (!reqNode || reqNode.enabled === false) {
      if (isNodeRequiredInMode(reqId, mode) || mode === 'greenfield') {
        push(
          'error',
          'contract',
          `节点「${node.id}」依赖前置阶段「${reqId}」，但「${reqId}」缺失或已禁用。`,
          `启用「${reqId}」并将其连接在「${node.id}」之前。`,
          node.id,
        );
      }
      continue;
    }
    if (!isReachable(children, reqId, node.id)) {
      push(
        'error',
        'contract',
        `节点「${node.id}」必须在前置阶段「${reqId}」之后沿依赖链执行，不允许前置或并行。`,
        `调整 dependsOn 连线，使「${reqId}」严格可达「${node.id}」。`,
        node.id,
      );
    }
  }
}

function checkVerificationGatesBeforeRelease(byId, children, push) {
  const releaseNode = byId.get('release');
  if (!releaseNode || releaseNode.enabled === false) return;
  for (const gateId of VERIFICATION_NODE_IDS) {
    const gate = byId.get(gateId);
    if (!gate || gate.enabled === false) continue;
    if (!isReachable(children, gateId, 'release')) {
      push(
        'error',
        'contract',
        `已启用的验收阶段「${gateId}」必须排在「release」之前。`,
        `调整 dependsOn 连线，确保「${gateId}」在「release」之前执行。`,
        'release',
      );
    }
  }
}

function validateRegistryPrerequisites(draft, byId, children, push) {
  const mode = draft.executionMode === 'brownfield' ? 'brownfield' : 'greenfield';
  for (const node of byId.values()) {
    if (node.enabled !== false) checkNodeRequiredPredecessors(node, mode, byId, children, push);
  }
  checkVerificationGatesBeforeRelease(byId, children, push);
}

function validateGreenfieldPhaseOrder(draft, byId, layers, children, hasCycle, push) {
  validateRegistryPrerequisites(draft, byId, children, push);
  if (draft.executionMode === 'brownfield') return;
  validateGreenfieldExecutionContract(draft, byId, layers, children, hasCycle, push);
  const layerIndex = new Map();
  layers.forEach((layerIds, idx) => {
    for (const id of layerIds) layerIndex.set(id, idx);
  });
  const codingLayer = layerIndex.get('coding');
  validatePreCodingBeforeCoding(byId, layerIndex, codingLayer, push);
  validateExecutionStageOrder(byId, layerIndex, codingLayer, push);
}

function validateLayerWriteConflicts(activeInLayer, push) {
  for (let i = 0; i < activeInLayer.length; i += 1) {
    for (let j = i + 1; j < activeInLayer.length; j += 1) {
      const a = activeInLayer[i];
      const b = activeInLayer[j];
      for (const pa of a.writePaths) {
        for (const pb of b.writePaths) {
          if (pathsOverlap(pa, pb)) {
            push(
              'error',
              'conflict',
              `同层并行节点「${a.id}」与「${b.id}」写入范围冲突（${pa} ↔ ${pb}）。`,
              `为 ${a.id} 与 ${b.id} 添加先后依赖边，或拆开两者的 writePaths 避免并发覆盖。`,
              b.id,
            );
          }
        }
      }
    }
  }
}

function validateWritePathLayers(layers, byId, push) {
  for (const layerIds of layers) {
    const activeInLayer = layerIds
      .map(id => byId.get(id))
      .filter(n => n && n.enabled !== false && Array.isArray(n.writePaths) && n.writePaths.length > 0);
    validateLayerWriteConflicts(activeInLayer, push);
  }
}

/**
 * 3-Level Static Workflow Validator (Contract B.2):
 * - Layer 1 (structure): unique IDs, required core stages enabled, DAG acyclicity, start->release reachability, rework bounds
 * - Layer 2 (contract): non-empty titles, valid role/kind, brownfield repoPath requirement, PERT O<=M<=P, greenfield phase boundaries
 * - Layer 3 (conflict): overlapping `writePaths` across parallel nodes in the same topological layer
 */
export function validateWorkflowGraph(rawDraft) {
  const draft = rawDraft && typeof rawDraft === 'object' ? rawDraft : { nodes: [] };
  const issues = [];
  const push = (level, layer, message, suggestion, nodeId = null) => {
    issues.push(makeIssue(level, layer, message, suggestion, nodeId, issues.length));
  };

  const nodes = Array.isArray(draft.nodes) ? draft.nodes : [];
  if (!nodes.length) {
    push('error', 'structure', '工作流至少需要包含 1 个节点。', '恢复默认 10 节点工作流模板或新增节点。');
    return { valid: false, issues, layers: [], executionPlan: null };
  }

  if (!Number.isInteger(draft.maxReworkRounds) || draft.maxReworkRounds < 1 || draft.maxReworkRounds > 5) {
    push('error', 'structure', `全局最大返工轮次（${draft.maxReworkRounds}）必须在 1~5 之间。`, '将 maxReworkRounds 调整为 1~5。');
  }

  const byId = indexWorkflowNodes(nodes, push);
  validateCoreNodesAndEdges(byId, draft.executionMode, push);
  const { layers, children, hasCycle } = computeTopologicalLayers(byId, push);
  validateIntakeReachability(byId, children, push);

  if (!VALID_MODES.has(draft.executionMode)) {
    push('error', 'contract', `不支持的执行模式：${draft.executionMode}。`, '选择 greenfield 或 brownfield。');
  }
  if (draft.executionMode === 'brownfield' && !String(draft.targetRepoPath || '').trim()) {
    push('error', 'contract', '已有仓库增量模式（brownfield）必须指定本地 Git 仓库路径。', '在工作流配置或启动弹窗中填写并检测 targetRepoPath。', 'coding');
  }
  for (const node of byId.values()) validateNodeContract(node, push);
  validateGreenfieldPhaseOrder(draft, byId, layers, children, hasCycle, push);
  validateWritePathLayers(layers, byId, push);

  const valid = !issues.some(item => item.level === 'error');
  const executionPlan = valid && draft.executionMode !== 'brownfield'
    ? buildGreenfieldExecutionPlan(draft, byId, layers, children)
    : null;

  return {
    valid,
    issues,
    layers,
    executionPlan,
  };
}

function collectChangedNodes(prevNodes, nextNodes, explicitChangedIds) {
  const changed = new Set(Array.isArray(explicitChangedIds) ? explicitChangedIds.map(String) : []);
  for (const [id, node] of nextNodes.entries()) {
    const prev = prevNodes.get(id);
    if (!prev || JSON.stringify(prev) !== JSON.stringify(node)) changed.add(id);
  }
  for (const id of prevNodes.keys()) {
    if (!nextNodes.has(id)) changed.add(id);
  }
  return changed;
}

/**
 * Compute Change Impact blast radius when editing a workflow graph (Contract B.2).
 */
export function analyzeChangeImpact(previousDraft, nextDraft, explicitChangedIds = []) {
  const prevNodes = new Map((previousDraft?.nodes || []).map(n => [n.id, n]));
  const nextNodes = new Map((nextDraft?.nodes || []).map(n => [n.id, n]));
  const changed = collectChangedNodes(prevNodes, nextNodes, explicitChangedIds);

  const children = new Map();
  for (const node of nextNodes.values()) {
    for (const dep of node.dependsOn || []) {
      if (!children.has(dep)) children.set(dep, []);
      children.get(dep).push(node.id);
    }
  }

  const affected = new Set();
  const queue = [...changed];
  while (queue.length) {
    const cur = queue.shift();
    for (const child of children.get(cur) || []) {
      if (!affected.has(child)) {
        affected.add(child);
        queue.push(child);
      }
    }
  }

  return {
    changedNodeIds: [...changed],
    affectedDownstreamIds: [...affected],
  };
}

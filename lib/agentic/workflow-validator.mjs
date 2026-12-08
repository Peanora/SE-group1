import { createHash } from 'node:crypto';
import {
  CONTRACT_VERSION,
  EXECUTION_MODES,
  REQUIRED_CORE_NODE_IDS,
  WORKFLOW_NODE_KINDS,
  WORKFLOW_ROLES,
  createDefaultWorkflowGraphDraft,
} from '../core/contracts.mjs';

const VALID_MODES = new Set(EXECUTION_MODES);
const VALID_KINDS = new Set(WORKFLOW_NODE_KINDS);
const VALID_ROLES = new Set(WORKFLOW_ROLES);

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

export function normalizeWorkflowGraphDraft(input, projectId = '') {
  const base = createDefaultWorkflowGraphDraft({
    projectId: String(input?.projectId || projectId || ''),
    executionMode: VALID_MODES.has(input?.executionMode) ? input.executionMode : 'greenfield',
    targetRepoPath: input?.targetRepoPath ?? null,
    sourceCommit: input?.sourceCommit ?? null,
  });
  if (!input || typeof input !== 'object') return base;

  const rawNodes = Array.isArray(input.nodes) && input.nodes.length ? input.nodes : base.nodes;
  const nodes = rawNodes
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const id = String(item.id || `node-${idx + 1}`).trim();
      const estimate = item.estimate && typeof item.estimate === 'object'
        ? {
          optimisticHours: Number(item.estimate.optimisticHours),
          mostLikelyHours: Number(item.estimate.mostLikelyHours),
          pessimisticHours: Number(item.estimate.pessimisticHours),
          storyPoints: Number(item.estimate.storyPoints ?? 2),
        }
        : undefined;
      return {
        id,
        kind: VALID_KINDS.has(item.kind) ? item.kind : 'task',
        title: String(item.title ?? '').trim(),
        enabled: item.enabled !== false,
        assignedRole: VALID_ROLES.has(item.assignedRole) ? item.assignedRole : 'coding',
        requireHumanApproval: Boolean(item.requireHumanApproval),
        dependsOn: Array.isArray(item.dependsOn)
          ? [...new Set(item.dependsOn.map(d => String(d || '').trim()).filter(Boolean))]
          : [],
        writePaths: Array.isArray(item.writePaths)
          ? [...new Set(item.writePaths.map(p => String(p || '').trim()).filter(Boolean))]
          : [],
        maxRetries: Number.isFinite(Number(item.maxRetries)) ? Math.max(1, Math.min(5, Math.round(Number(item.maxRetries)))) : 2,
        ...(estimate ? { estimate } : {}),
      };
    });

  const maxReworkRounds = Number.isFinite(Number(input.maxReworkRounds))
    ? Math.round(Number(input.maxReworkRounds))
    : 3;

  return {
    contractVersion: CONTRACT_VERSION,
    projectId: String(input.projectId || projectId || ''),
    baseVersionTag: input.baseVersionTag ? String(input.baseVersionTag) : null,
    executionMode: VALID_MODES.has(input.executionMode) ? input.executionMode : 'greenfield',
    targetRepoPath: input.targetRepoPath ? String(input.targetRepoPath).trim() : null,
    sourceCommit: input.sourceCommit ? String(input.sourceCommit).trim() : null,
    enableCrossCritique: input.enableCrossCritique !== false,
    maxReworkRounds,
    nodes,
  };
}

/**
 * 3-Level Static Workflow Validator (Contract B.2):
 * - Layer 1 (structure): unique IDs, required core stages enabled, DAG acyclicity, start->release reachability, rework bounds
 * - Layer 2 (contract): non-empty titles, valid role/kind, brownfield repoPath requirement, PERT O<=M<=P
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
    return { valid: false, issues, layers: [] };
  }

  // Layer 1: Structural invariants
  if (!Number.isInteger(draft.maxReworkRounds) || draft.maxReworkRounds < 1 || draft.maxReworkRounds > 5) {
    push('error', 'structure', `全局最大返工轮次（${draft.maxReworkRounds}）必须在 1~5 之间。`, '将 maxReworkRounds 调整为 1~5。');
  }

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

  for (const coreId of REQUIRED_CORE_NODE_IDS) {
    const core = byId.get(coreId);
    if (!core) {
      push('error', 'structure', `缺少核心必选阶段节点「${coreId}」。`, `保留核心节点 ${coreId} 以确保研发与交付闭环。`, coreId);
    } else if (core.enabled === false) {
      push('error', 'structure', `核心必选阶段「${coreId}」不允许禁用。`, `重新启用节点 ${coreId}。`, coreId);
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

  // Kahn's topological sort & layering across all nodes
  const inDegree = new Map();
  const children = new Map();
  for (const id of byId.keys()) {
    inDegree.set(id, 0);
    children.set(id, []);
  }
  for (const node of byId.values()) {
    for (const dep of node.dependsOn || []) {
      if (byId.has(dep) && dep !== node.id) {
        children.get(dep).push(node.id);
        inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
      }
    }
  }

  const layers = [];
  let frontier = [...inDegree.entries()].filter(([, deg]) => deg === 0).map(([id]) => id);
  const visited = new Set();
  while (frontier.length) {
    layers.push(frontier);
    const next = [];
    for (const id of frontier) {
      visited.add(id);
      for (const childId of children.get(id) || []) {
        const deg = (inDegree.get(childId) ?? 1) - 1;
        inDegree.set(childId, deg);
        if (deg === 0) next.push(childId);
      }
    }
    frontier = next;
  }

  if (visited.size < byId.size) {
    const cycleNodes = [...byId.keys()].filter(id => !visited.has(id));
    push(
      'error',
      'structure',
      `工作流 DAG 存在循环依赖（涉及节点：${cycleNodes.join(', ')}）。`,
      '断开环路中的依赖边，返工循环由受控返工预算机制管理。',
      cycleNodes[0] || null,
    );
  }

  // Reachability from intake -> release
  if (byId.has('intake') && byId.has('release')) {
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

  // Layer 2: Contract & semantic checks
  if (!VALID_MODES.has(draft.executionMode)) {
    push('error', 'contract', `不支持的执行模式：${draft.executionMode}。`, '选择 greenfield 或 brownfield。');
  }
  if (draft.executionMode === 'brownfield' && !String(draft.targetRepoPath || '').trim()) {
    push('error', 'contract', '已有仓库增量模式（brownfield）必须指定本地 Git 仓库路径。', '在工作流配置或启动弹窗中填写并检测 targetRepoPath。', 'coding');
  }

  for (const node of byId.values()) {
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

  // Layer 3: Parallel writePaths conflict detection
  for (const layerIds of layers) {
    const activeInLayer = layerIds
      .map(id => byId.get(id))
      .filter(n => n && n.enabled !== false && Array.isArray(n.writePaths) && n.writePaths.length > 0);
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

  const hasError = issues.some(item => item.level === 'error');
  return {
    valid: !hasError,
    issues,
    layers,
  };
}

/**
 * Compute Change Impact blast radius when editing a workflow graph (Contract B.2).
 */
export function analyzeChangeImpact(previousDraft, nextDraft, explicitChangedIds = []) {
  const prevNodes = new Map((previousDraft?.nodes || []).map(n => [n.id, n]));
  const nextNodes = new Map((nextDraft?.nodes || []).map(n => [n.id, n]));
  const changed = new Set(Array.isArray(explicitChangedIds) ? explicitChangedIds.map(String) : []);

  for (const [id, node] of nextNodes.entries()) {
    const prev = prevNodes.get(id);
    if (!prev || JSON.stringify(prev) !== JSON.stringify(node)) {
      changed.add(id);
    }
  }
  for (const id of prevNodes.keys()) {
    if (!nextNodes.has(id)) changed.add(id);
  }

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

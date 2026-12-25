import { createHash } from 'node:crypto';
import { WORKFLOW_ROLES } from '../../core/contracts.mjs';
import {
  PRE_CODING_NODE_IDS,
  VERIFICATION_NODE_IDS,
  getNodeSpec,
} from './node-registry.mjs';

export const ACCEPTANCE_SEGMENT_ORDER = Object.freeze(['api_test', 'e2e_test', 'review']);
const VALID_ROLES = new Set(WORKFLOW_ROLES);
const VALID_MEETING_MODES = new Set(['discussion', 'source', 'compact_kickoff']);
const PRE_CODING_SET = new Set(PRE_CODING_NODE_IDS);
const VERIFICATION_SET = new Set(VERIFICATION_NODE_IDS);

function graphHashOf(draft) {
  return createHash('sha256').update(JSON.stringify(draft), 'utf8').digest('hex');
}

export function isGraphReachable(children, fromId, targetId) {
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

function classifyCustomGateSlot(nodeId, byId, children) {
  const hasCore = ['coding', 'api_test', 'review', 'release'].every(id => byId.has(id));
  if (!hasCore) return 'unknown';
  const beforeCoding = isGraphReachable(children, nodeId, 'coding');
  const afterCoding = isGraphReachable(children, 'coding', nodeId);
  if (beforeCoding && !afterCoding) return 'pre_coding';

  const beforeApi = isGraphReachable(children, nodeId, 'api_test');
  if (afterCoding && beforeApi) return 'post_coding';

  const afterReview = isGraphReachable(children, 'review', nodeId);
  const beforeRelease = isGraphReachable(children, nodeId, 'release');
  if (afterReview && beforeRelease) return 'pre_release';

  const afterApi = isGraphReachable(children, 'api_test', nodeId);
  const beforeReview = isGraphReachable(children, nodeId, 'review');
  if ((afterApi && beforeReview) || (afterCoding && beforeReview && !beforeApi)) {
    return 'inside_acceptance';
  }
  return 'cross_phase';
}

function validateMeetingMode(draft, push) {
  if (draft.meetingMode === undefined || draft.meetingMode === null || draft.meetingMode === '') return;
  if (!VALID_MEETING_MODES.has(String(draft.meetingMode).trim())) {
    push(
      'error',
      'contract',
      `不支持的需求会议模式「${draft.meetingMode}」。`,
      '仅支持 discussion（多角色讨论）或 source（原文基线）。',
      'meeting',
    );
  }
}

function validateEnabledConditionalPredecessors(byId, children, push) {
  for (const node of byId.values()) {
    if (node.enabled === false) continue;
    const spec = getNodeSpec(node.id);
    if (!spec?.mustFollowIfEnabled?.length) continue;
    for (const reqId of spec.mustFollowIfEnabled) {
      const reqNode = byId.get(reqId);
      if (!reqNode || reqNode.enabled === false) continue;
      if (!isGraphReachable(children, reqId, node.id)) {
        push(
          'error',
          'contract',
          `已启用前置阶段「${reqId}」时，节点「${node.id}」必须沿依赖链排在「${reqId}」之后，不允许前置或并行。`,
          `调整 dependsOn 连线，使「${reqId}」严格可达「${node.id}」，或禁用「${reqId}」。`,
          node.id,
        );
      }
    }
  }
}

function validateBuiltinRoleBinding(byId, push) {
  for (const node of byId.values()) {
    if (node.enabled === false) continue;
    const spec = getNodeSpec(node.id);
    if (!spec?.defaultRole) continue;
    if (!VALID_ROLES.has(node.assignedRole)) continue;
    if (node.assignedRole !== spec.defaultRole) {
      push(
        'error',
        'contract',
        `绿地模式内置节点「${node.id}」固定绑定执行角色「${spec.defaultRole}」，不支持替换为「${node.assignedRole}」（运行时不会按替换角色重绑提示词与工具）。`,
        `将节点「${node.id}」的 assignedRole 恢复为「${spec.defaultRole}」。`,
        node.id,
      );
    }
  }
}

function validateEnabledChainReachability(byId, children, push) {
  const hasIntake = byId.has('intake');
  const hasRelease = byId.has('release');
  const hasCoding = byId.has('coding');
  for (const node of byId.values()) {
    if (node.enabled === false) continue;
    if (hasIntake && node.id !== 'intake' && !isGraphReachable(children, 'intake', node.id)) {
      push(
        'error',
        'contract',
        `已启用节点「${node.id}」无法从起点「intake」沿依赖链到达，无法保证确定执行顺序。`,
        `将「${node.id}」接入从 intake 出发的依赖链中。`,
        node.id,
      );
    }
    if (hasRelease && node.id !== 'release' && !isGraphReachable(children, node.id, 'release')) {
      push(
        'error',
        'contract',
        `已启用节点「${node.id}」未汇入终点「release」，不会被主交付链路消费。`,
        `将「${node.id}」连接至下游直至 release，或禁用该节点。`,
        node.id,
      );
    }
    if (hasCoding && PRE_CODING_SET.has(node.id) && !isGraphReachable(children, node.id, 'coding')) {
      push(
        'error',
        'contract',
        `绿地模式中已启用的前置阶段「${node.id}」必须沿依赖链严格排在「coding」之前。`,
        `调整 dependsOn 连线，使「${node.id}」严格可达「coding」。`,
        node.id,
      );
    }
  }
}

function validateCustomNodes(byId, children, hasCycle, push) {
  for (const node of byId.values()) {
    if (getNodeSpec(node.id)) continue;
    if (node.enabled === false) continue;
    if (node.kind !== 'human_gate') {
      push(
        'error',
        'contract',
        `绿地模式暂不支持执行自定义「${node.kind}」节点「${node.id}」（无对应可执行处理器，拒绝静默跳过）。`,
        `移除或禁用节点「${node.id}」，或改用受支持的自定义人工审批门禁（kind=human_gate）。`,
        node.id,
      );
      continue;
    }
    if (!node.requireHumanApproval) {
      push(
        'error',
        'contract',
        `自定义人工审批门禁「${node.id}」必须开启 requireHumanApproval: true，不能配置为无停靠的空门禁。`,
        `为节点「${node.id}」设置 requireHumanApproval: true，或禁用该节点。`,
        node.id,
      );
      continue;
    }
    if (hasCycle) continue;
    const slot = classifyCustomGateSlot(node.id, byId, children);
    if (slot === 'inside_acceptance') {
      push(
        'error',
        'contract',
        `绿地模式中 api_test → e2e_test → review 为共享验收编排段，不支持在段内插入自定义节点「${node.id}」。`,
        `请移除段内节点「${node.id}」，改为直接在 api_test / e2e_test / review 上开启 requireHumanApproval: true，或将其移至 coding→api_test 之间或 review→release 之间。`,
        node.id,
      );
    } else if (slot === 'cross_phase') {
      push(
        'error',
        'contract',
        `自定义人工审批门禁「${node.id}」跨越了绿地执行阶段边界或与主链路并行，无法确定唯一停靠时机。`,
        `请将「${node.id}」明确串联在编码前链路、coding→api_test 之间或 review→release 之间。`,
        node.id,
      );
    }
  }
}

/**
 * Validate greenfield execution consistency so every valid workflow graph compiles
 * to a real, faithful runtime schedule without silently skipping nodes, roles, or order.
 */
export function validateGreenfieldExecutionContract(draft, byId, layers, children, hasCycle, push) {
  validateMeetingMode(draft, push);
  validateBuiltinRoleBinding(byId, push);
  if (!hasCycle) {
    validateEnabledConditionalPredecessors(byId, children, push);
    validateEnabledChainReachability(byId, children, push);
  }
  validateCustomNodes(byId, children, hasCycle, push);
}

function sortLayerForExecution(layerIds, byId) {
  return [...layerIds].sort((left, right) => {
    const leftGate = !getNodeSpec(left) && byId.get(left)?.kind === 'human_gate' ? 0 : 1;
    const rightGate = !getNodeSpec(right) && byId.get(right)?.kind === 'human_gate' ? 0 : 1;
    return leftGate - rightGate;
  });
}

function buildNextNodeMap(flatOrder, byId) {
  const nextById = {};
  for (let i = 0; i < flatOrder.length; i += 1) {
    const cur = flatOrder[i];
    let next = null;
    for (let j = i + 1; j < flatOrder.length; j += 1) {
      const candidate = flatOrder[j];
      const node = byId.get(candidate);
      if (!node || node.enabled !== false) {
        next = candidate === 'acceptance' ? 'api_test' : candidate;
        break;
      }
    }
    nextById[cur] = next;
  }
  return nextById;
}

function placeCompiledNode(id, node, state, byId, children) {
  if (PRE_CODING_SET.has(id)) {
    state.preBucket.push(id);
    return;
  }
  if (id === 'coding' || id === 'release') {
    state.execBucket.push(id);
    return;
  }
  if (VERIFICATION_SET.has(id)) {
    if (!state.acceptanceEmitted) {
      state.acceptanceEmitted = true;
      state.execBucket.push('acceptance');
    }
    return;
  }
  if (node.kind === 'human_gate') {
    state.customHumanGateIds.push(id);
    const slot = node.enabled === false ? 'pre_coding' : classifyCustomGateSlot(id, byId, children);
    if (slot === 'pre_coding') {
      state.preBucket.push(id);
    } else {
      state.executionCustomGateIds.push(id);
      state.execBucket.push(id);
    }
  }
}

function collectAcceptanceGates(byId) {
  const gates = {};
  for (const accId of ACCEPTANCE_SEGMENT_ORDER) {
    const accNode = byId.get(accId);
    gates[accId] = Boolean(accNode?.enabled !== false && (accNode?.requireHumanApproval || accNode?.kind === 'human_gate'));
  }
  return gates;
}

/**
 * Compile a validated greenfield workflow graph into an explicit, single-source-of-truth
 * execution plan shared by validation, scheduling, and runtime delivery.
 */
export function buildGreenfieldExecutionPlan(draft, byId, layers, children) {
  const preCodingLayers = [];
  const executionLayers = [];
  const state = {
    preBucket: [],
    execBucket: [],
    customHumanGateIds: [],
    executionCustomGateIds: [],
    acceptanceEmitted: false,
  };

  for (const rawLayer of layers) {
    state.preBucket = [];
    state.execBucket = [];
    for (const id of sortLayerForExecution(rawLayer, byId)) {
      const node = byId.get(id);
      if (node) placeCompiledNode(id, node, state, byId, children);
    }
    if (state.preBucket.length) preCodingLayers.push(state.preBucket);
    if (state.execBucket.length) executionLayers.push(state.execBucket);
  }

  const flatSchedule = [...preCodingLayers.flat(), ...executionLayers.flat()];
  return {
    mode: 'greenfield',
    graphHash: graphHashOf(draft),
    preCodingLayers,
    executionLayers,
    preCodingOrder: preCodingLayers.flat(),
    executionOrder: executionLayers.flat(),
    customHumanGateIds: state.customHumanGateIds,
    executionCustomGateIds: state.executionCustomGateIds,
    nextNodeById: buildNextNodeMap(flatSchedule, byId),
    acceptanceSegment: {
      handlerId: 'acceptance',
      sharedOrchestration: true,
      orderedNodeIds: [...ACCEPTANCE_SEGMENT_ORDER],
      gates: collectAcceptanceGates(byId),
    },
  };
}

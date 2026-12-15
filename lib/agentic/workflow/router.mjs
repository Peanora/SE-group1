// Software workflows keep their compiled order and existing gates. Data workspaces
// instead supply durable tickets and explicitly disjoint output namespaces.
export function serialDecisions(layers) {
  return layers.flatMap((layer, wave) =>
    layer.map((id) => ({
      id,
      wave,
      strategy: 'baseline',
      reason: '沿用已确认的开发流程及原有审批顺序',
      effect: 'serial',
    })),
  );
}

const inside = (parent, child) => child === parent || child.startsWith(parent + '/');
const overlaps = (a, b) => a.writes.some((x) => b.writes.some((y) => inside(x, y) || inside(y, x)));

// A failed check can propose a rework target. Only an explicit user action
// may invalidate prior results or issue additional model requests.
export function recoveryDecision(t, failure, edition) {
  if (failure === 'criteria_failed')
    return { target: 'join', reason: '可重新核对图片归属。补充资料、调整字段或修改验收条件需新建创作。' };
  if (failure === 'review_rejected') {
    return { target: 'editor', reason: '评阅发现具体问题，退回编辑。修改后重新制作、验证和评阅。' };
  }
  if (t.id === 'verify' && ['A', 'B'].includes(edition)) {
    return {
      target: 'build_' + edition.toLowerCase(),
      reason: '验收未通过，可重建受影响的方案。其他已验证的独立步骤保留。',
    };
  }
  if (t.id === 'publish') return { target: 'verify', reason: '交付被拦截，可从候选版本重新验收。' };
  if (t.binding) return { target: t.id, reason: '该角色没有自动重发。可确认后重试，或改用本地处理。' };
  return { target: t.id, reason: '可以分别检查资料和失败原因，保留其他独立步骤。' };
}

function validateDependencies(tickets) {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  if (byId.size !== tickets.length) throw Error('拒绝重复任务。');
  const visiting = new Set(),
    visited = new Set();
  function visit(id) {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw Error('任务中有循环依赖。');
    const task = byId.get(id);
    if (!task) throw Error('未知依赖。');
    visiting.add(id);
    for (const dep of task.deps) visit(dep);
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of byId.keys()) visit(id);
  return byId;
}

export function expandTickets(existing, children, parentId, { maxDepth = 3, maxNodes = 64 } = {}) {
  if (existing.length + children.length > maxNodes) throw Error('任务数量超过本轮范围。');
  const parent = existing.find((t) => t.id === parentId);
  if (!parent) throw Error('找不到父任务。');
  const depth = (parent.depth ?? 0) + 1;
  if (depth > maxDepth) throw Error('子任务深度越界。');
  const tasks = children.map((t) => {
    for (const dest of t.writes) {
      if (!/^[a-z][a-z0-9_-]*(?:\/[a-z0-9_-]+)*$/u.test(dest) || !parent.writes.some((src) => inside(src, dest))) {
        throw Error('子任务写入权限超出父任务。');
      }
    }
    return { ...t, parentId, depth };
  });
  const byId = validateDependencies([...existing, ...tasks]);
  for (const t of tasks) {
    if (!t.deps.includes(parentId) || !t.expected || !t.verifier || !t.rollback)
      throw Error('子任务缺少父任务依赖或验收约定。');
    if (!byId.has(t.id) || !/^[a-z][a-z0-9_-]{0,48}$/u.test(t.id)) throw Error('任务标识有误。');
  }
  return tasks;
}

export function affectedBy(tickets, target) {
  const byId = validateDependencies(tickets);
  if (!byId.has(target)) throw Error('未找到需要返工的任务。');
  const result = new Set([target]);
  for (const id of result) for (const t of tickets) if (t.deps.includes(id)) result.add(t.id);
  return result;
}

function withEvidence(t) {
  if (t.status !== 'completed') return false;
  if (!/^[a-f0-9]{64}$/u.test(t.evidence?.digest)) throw Error('完成节点缺少有效证据。');
  return true;
}
export function decideBatch(tickets, { width = 3 } = {}) {
  const byId = validateDependencies(tickets);
  if (!Number.isInteger(width) || width < 1 || width > 8) throw Error('工作并行度无效。');
  const ready = tickets.filter((t) => t.status === 'pending' && t.deps.every((id) => withEvidence(byId.get(id))));
  const busy = tickets.filter((t) => t.status === 'running');
  const batch = [];
  for (const t of ready) {
    if (busy.length >= width) break;
    if (busy.some((other) => overlaps(t, other))) continue;
    const reason = t.rule || (t.deps.length ? '前置结果已核验，写入范围独立' : '读取经用户选择的工作目录');
    batch.push({ id: t.id, strategy: 'evidence', reason, effect: 'dispatch' });
    busy.push(t);
  }
  return batch;
}

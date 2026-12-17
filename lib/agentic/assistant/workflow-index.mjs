// Keep the single active approval fields for old clients. Previous engineering
// nodes keep their own input edition, ticket, run and signed release evidence.
export function engineeringNodes(turn) {
  const nodes = [...(turn.developments ?? [])];
  if (turn.workflow) nodes.push({ workflow: turn.workflow, proposal: turn.proposal });
  return nodes;
}

export function approvedEngineeringNodes(turn) {
  return engineeringNodes(turn).filter(item => item.workflow.report?.verified);
}

export function projectEngineeringNode(turn, nodeId) {
  const item = engineeringNodes(turn).find(item => item.workflow.nodeId === nodeId);
  if (!item) throw Object.assign(new Error('没有对应的研发节点 ' + nodeId), { status: 409 });
  return { ...turn, workflow: item.workflow, proposal: item.proposal };
}

export function startEngineeringNode(turn, workflow, proposal) {
  if (turn.workflow) {
    if (!turn.workflow.report?.verified || !turn.proposal?.runId)
      throw new Error('上一项研发尚未取得正式交付凭据。');
    if (engineeringNodes(turn).some(item => item.workflow.nodeId === workflow.nodeId))
      throw new Error('研发节点不能重复绑定。');
    (turn.developments ??= []).push({ workflow: turn.workflow, proposal: turn.proposal });
  }
  turn.workflow = workflow;
  turn.proposal = proposal;
}

export function releasePath(path) {
  if (typeof path !== 'string' || path.length > 180 ||
    !/^(?:README\.md|(?:docs|public\/data|data)\/(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.(?:md|json|txt|csv))$/iu.test(path)
    || path.includes('..')) throw new Error('只允许引用已验收交付包的 README.md、docs、data 或 public/data 下的文本资料。');
  return path;
}

export function upstreamNodes(queue, node) {
  const byId = new Map(queue.map(item => [item.id, item]));
  const ancestors = new Set(node.after);
  for (const id of ancestors) {
    const item = byId.get(id);
    for (const dep of item?.after ?? []) ancestors.add(dep);
  }
  return ancestors;
}

export function dependencyReceipts(turn, node) {
  const ancestors = upstreamNodes(turn.queue, node);
  return approvedEngineeringNodes(turn).filter(item => ancestors.has(item.workflow.nodeId))
    .map(({ workflow: { nodeId, report } }) => ({
      nodeId, runId: report.id, version: report.archive || report.commit, evidence: report.evidence,
      message: report.message, checks: report.checks,
    }));
}

export function invalidateDependents(view, nodeId, message) {
  const latest = new Map((view.routes ?? []).map(r => [r.id, r]));
  const invalid = new Set([nodeId]);
  for (const id of invalid) for (const row of latest.values()) {
    if ((row.after ?? []).includes(id)) invalid.add(row.id);
  }
  for (const id of invalid) {
    const row = latest.get(id);
    if (row) Object.assign(row, { status: 'stale', detail: message });
    const item = engineeringNodes(view).find(w => w.workflow.nodeId === id);
    if (item?.workflow?.report) item.workflow.report.verified = false;
  }
  delete view.verification;
  return { ...view, status: 'invalidated', answer: message, invalidated: true, unsafe: true };
}

import { APPROACHES } from '../workflow/strategy.mjs';
import { staleReview } from './worker-proof.mjs';
import { safePath } from './files.mjs';
import { releasePath, upstreamNodes } from './workflow-index.mjs';
import { hashJson } from '../workspace/library.mjs';
import { now } from './ledger.mjs';
import { available } from './catalog.mjs';
import { compileTaskLayers } from '../workflow/scheduler.mjs';

const localSteps = new Set([
  'list',
  'read',
  'search',
  'hash',
  'write',
  'replace',
  'copyImage',
  'compute',
  'skill',
  'browser',
  'run',
  'check',
  'candidate',
  'adopt',
]);
const words = (raw, limit, what) => {
  if (
    !Array.isArray(raw) ||
    raw.length > limit ||
    raw.some((s) => typeof s !== 'string' || !s.trim() || s.length > 80)
  )
    throw Error(what + ' 需要简短的字符串数组。');
  return [...new Set(raw)];
};

function localNode(ctx, parent, task) {
  const { actions } = task;
  const allowed = available(ctx, parent);
  if (
    !Array.isArray(actions) ||
    !actions.length ||
    actions.length > 8 ||
    actions.some((a) => !localSteps.has(a?.tool) || !allowed.includes(a.tool))
  )
    throw Error('本地节点仅支持本轮已授权的文件、程序与验证工具。外部调用、再次编排和审批必须单独进行。');
  if (task.outputs || task.role || task.executor || task.publish || task.retry)
    throw Error('本地动作与协作者分工请分别安排。');
  return { actions, needs: [...new Set(actions.map((a) => a.tool))] };
}

function validateOutputs(ctx, task, role, outputs) {
  if (
    !Array.isArray(outputs) ||
    outputs.length > 8 ||
    new Set(outputs.map((s) => safePath(s).toLowerCase())).size !== outputs.length
  )
    throw Error('协作者成果有重名或超过 8 项。');
  if (outputs.length && (!ctx.turn.contribute || ctx.turn.readOnly || role === 'review'))
    throw Error('当前分工未获得候选稿写入权限。');
  if (task.publish && !outputs.length) throw Error('请指明要纳入的候选稿。');
}

function workerNode(ctx, task) {
  const { calls = 1, role = 'auto', executor, needs = [], outputs = [] } = task;
  if (!ctx.turn.workers) throw Error('没有打开协作。可改为本地工具步骤。');
  if (!Number.isInteger(calls) || calls < 1 || calls > 10) throw Error('单项分工请分配 1 到 10 次请求。');
  if (
    !['auto', 'spec', 'planning', 'review'].includes(role) ||
    (executor !== undefined && !['managed', 'native'].includes(executor))
  )
    throw Error('请选择已授权的角色与执行方式。');
  validateOutputs(ctx, task, role, outputs);
  return {
    calls,
    role,
    executor,
    needs: words(needs, 12, 'needs'),
    outputs,
    publish: task.publish === true,
    retry: task.retry === true,
  };
}

function checkedVersion(ctx, versionId) {
  if (versionId !== undefined && !ctx.workflowVersions?.some((v) => v.id === versionId))
    throw Error('只能建议当前项目可用的已锁定工作流。');
}

function checkDevelopmentRequest(ctx, raw) {
  const forbidden = ['actions', 'role', 'outputs', 'retry', 'publish', 'executor', 'calls', 'needs'];
  if (ctx.turn.readOnly || (ctx.turn.proposal && !ctx.turn.workflow?.report?.verified) || forbidden.some((k) => raw[k] !== undefined))
    throw Error('软件开发仅可由主任务单独申请，请勿混用本地动作或协作者。');
}

function checkReleaseRefs(fromRelease) {
  if (!Array.isArray(fromRelease) || fromRelease.length > 4
    || fromRelease.some(f => !f || typeof f.nodeId !== 'string' || !f.nodeId))
    throw Error('fromRelease 需要至多四个指定前置节点和文件的引用。');
}

function developmentNode(ctx, raw) {
  checkDevelopmentRequest(ctx, raw);
  const { request, template = 'standard', include = [], fromRelease = [], versionId, approach } = raw.develop ?? {};
  checkReleaseRefs(fromRelease);
  checkedVersion(ctx, versionId);
  if (
    typeof request !== 'string' ||
    !request.trim() ||
    request.length > 16000 ||
    !['standard', 'fast'].includes(template)
  )
    throw Error('需要明确的软件需求和可用流程。');
  return {
    request: request.trim(),
    template,
    ...(versionId ? { versionId } : {}),
    ...(APPROACHES.includes(approach) ? { approach } : {}),
    include: words(include, 8, 'include').map(safePath),
    ...(fromRelease.length ? {
      fromRelease: fromRelease.map(({ nodeId, path }) => ({ nodeId, path: releasePath(path) })),
    } : {}),
    needs: ['develop'],
  };
}

function planNode(ctx, parent, raw) {
  if (typeof raw?.id !== 'string' || !/^[\p{L}\p{N}_-]{1,40}$/u.test(raw.id))
    throw Error('节点 id 请用 1 至 40 位文字、数字、下划线或短横线。');
  if (typeof raw.goal !== 'string' || !raw.goal.trim() || raw.goal.length > 1400)
    throw Error('请提供具体的节点目标。');
  const kind = raw.develop !== undefined ? 'development' : raw.actions === undefined ? 'worker' : 'local';
  const definition =
    kind === 'development'
      ? developmentNode(ctx, raw)
      : kind === 'local'
        ? localNode(ctx, parent, raw)
        : workerNode(ctx, raw);
  return {
    id: raw.id,
    goal: raw.goal.trim(),
    after: words(raw.after ?? [], 12, 'after'),
    kind,
    ...definition,
  };
}

function checkGraph(plan) {
  compileTaskLayers([...plan.values()]);
  const produced = new Set();
  for (const node of plan.values()) {
    for (const { nodeId } of node.fromRelease ?? []) {
      if (plan.get(nodeId)?.kind !== 'development' || !upstreamNodes([...plan.values()], node).has(nodeId))
        throw Error('交付包资料只能来自有依赖关系的前置工程 · ' + nodeId);
    }
    if (node.publish)
      for (const name of node.outputs) {
        if (produced.has(name.toLowerCase())) throw Error('不能自动纳入两个同名候选稿。');
        produced.add(name.toLowerCase());
      }
  }
}

export function latestRoutes(turn) {
  return new Map((turn.routes ?? []).map((event) => [event.id, event]));
}
export function routeView(turn) {
  return [...latestRoutes(turn).values()].map(
    ({ id, goal, status, after, attempt, role, executor, workerId, detail }) => ({
      id,
      goal: goal.slice(0, 180),
      status,
      after,
      attempt,
      role,
      executor,
      workerId,
      detail: detail?.slice(0, 440),
    }),
  );
}
export function schedule(turn, node, previous) {
  const row = {
    id: node.id,
    goal: node.goal,
    kind: node.kind,
    after: node.after,
    needs: node.needs,
    status: 'queued',
    created: now(),
    attempt: (previous?.attempt ?? 0) + 1,
    contract: hashJson(node),
  };
  (turn.routes ??= []).push(row);
  return row;
}

function checkSize(turn, tasks) {
  if (
    !Array.isArray(tasks) ||
    !tasks.length ||
    tasks.length > 12 ||
    (turn.routes?.length ?? 0) + tasks.length > 40
  )
    throw Error('每批可安排 1 至 12 个节点，每轮至多保留 40 次安排。');
  if (JSON.stringify(tasks).length > 160000) throw Error('编排参数过大，请先分批生成文件。');
}

function refreshRoutes(turn) {
  const current = latestRoutes(turn);
  let changed;
  do {
    changed = false;
    for (const item of current.values()) {
      if (item.status !== 'passed') continue;
      if (staleReview(turn, item) || item.after.some((id) => current.get(id)?.status !== 'passed')) {
        item.status = 'stale';
        item.detail = '复核后的文件或依赖已变化，请重新核对。';
        changed = true;
      }
    }
  } while (changed);
  return current;
}

function preserveReview(old, node, previous) {
  if (!old || (old.role !== 'review' && !old.needs.includes('review') && previous?.role !== 'review')) return;
  if (
    node.kind !== 'worker' ||
    (node.role !== 'review' && !node.needs.includes('review')) ||
    old.after.some((id) => !node.after.includes(id)) ||
    old.needs.some((name) => !node.needs.includes(name))
  )
    throw Error('复核节点需保留原复核角色、能力和全部依赖。请先修正成果再重新复核。');
}

export function revise(ctx, parent, tasks) {
  const { turn } = ctx;
  if (parent.depth) throw Error('任务图由主 Agent 管理，子任务可以在授权内委派。');
  checkSize(turn, tasks);
  const updated = tasks.map((task) => planNode(ctx, parent, task));
  if (new Set(updated.map((n) => n.id)).size !== updated.length) throw Error('节点 id 重复。');
  const plan = new Map((turn.queue ?? []).map((node) => [node.id, node]));
  const current = refreshRoutes(turn);
  for (const node of updated) {
    if (plan.get(node.id)?.kind === 'development' && node.kind !== 'development')
      throw Error('不能用普通动作替换开发验收。');
    if (current.get(node.id)?.status === 'passed') throw Error('已完成节点保留作证据。后续工作请使用新的 id。');
    preserveReview(plan.get(node.id), node, current.get(node.id));
    plan.set(node.id, node);
  }
  if (plan.size > 12) throw Error('单轮任务图最多 12 个节点。');
  checkGraph(plan);
  turn.queue = [...plan.values()];
  for (const node of updated) current.set(node.id, schedule(turn, node, current.get(node.id)));
  ctx.persist();
  return { plan, current };
}

export function verifyRoutes(turn) {
  const current = refreshRoutes(turn);
  for (const item of turn.queue ?? []) {
    const last = current.get(item.id);
    if (!last?.evidence || last.status !== 'passed')
      throw Error('任务图仍有未通过的节点 ' + item.id + '，请用相同 id 调整方案。');
    if (last.contract !== hashJson(item)) throw Object.assign(Error('节点约定已变化。'), { drift: true });
  }
}

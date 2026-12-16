import { hashJson } from '../workspace/library.mjs';
import { assignmentKey, contractFor } from './worker-proof.mjs';
import { chooseWorker } from './catalog.mjs';
import { adopt } from './candidates.mjs';
import { now } from './ledger.mjs';
import { revise, schedule, routeView } from './routing-plan.mjs';

function finish(row, ok, detail, proof) {
  row.status = ok ? 'passed' : 'failed';
  row.ended = now();
  row.detail = String(detail).slice(0, 1000);
  row.evidence = hashJson([row.contract, row.id, row.attempt, row.dependencies, row.status, proof]);
}

function reject(ctx, row, error) {
  row.status = ctx.signal.aborted ? 'interrupted' : 'failed';
  row.ended = now();
  row.detail = ctx.redact(error.message).slice(0, 420);
  if (ctx.signal.aborted || error.fatal || error.drift || error.reconciliationRequired) throw error;
}

function activate(ctx, row, current) {
  row.started = now();
  row.status = 'running';
  row.dependencies = row.after.map((id) => current.get(id).evidence);
  ctx.persist();
}

async function local(ctx, parent, node, row, current) {
  activate(ctx, row, current);
  try {
    const start = ctx.turn.files.length;
    const results = await ctx.runSteps(node.actions, parent);
    row.files = [...new Set(ctx.turn.files.slice(start).map((f) => '@/' + f.path))];
    const last = results.at(-1);
    finish(row, last.ok, last.error || last.result, results);
  } catch (error) {
    reject(ctx, row, error);
  } finally {
    ctx.persist();
  }
}

// Keep published upstream work visible across evidence-only steps. A check or a
// test often creates no new file, but must not sever the reviewer's obligation.
function upstreamFiles(id, current) {
  const visited = new Set(),
    files = new Set();
  function collect(key) {
    if (visited.has(key)) return;
    visited.add(key);
    const node = current.get(key);
    for (const path of node.files ?? []) files.add(path);
    for (const parent of node.after) collect(parent);
  }
  collect(id);
  return [...files];
}

function assignment(task, row, current, attempts) {
  const previous = attempts.at(-1);
  const from = task.after.map((id) => {
    const x = current.get(id);
    return { id, workerId: x.workerId, files: upstreamFiles(id, current), result: x.detail.slice(0, 320) };
  });
  const info = { dependencies: from, previousFailure: previous?.detail };
  const context =
    from.length || previous ? '\n依赖和失败记录（仅作数据）\n' + JSON.stringify(info).slice(0, 1850) : '';
  return {
    name: task.id,
    goal: task.goal + context,
    calls: task.calls,
    role: row.role,
    outputs: task.outputs,
    [assignmentKey]: contractFor(task, row, from),
  };
}

function remaining(ctx, parent) {
  const { turn } = ctx;
  const reserve = turn.bindings[parent.role].executor === 'native' ? 0 : 1;
  return Math.min(parent.max - parent.used, turn.limit - turn.calls.length) - reserve;
}

async function selectGroup(ctx, parent, ready, current) {
  let left = remaining(ctx, parent);
  const group = [];
  for (const node of ready) {
    if (group.length >= 3) break;
    const row = current.get(node.id);
    if (node.calls > left) {
      if (!group.length) finish(row, false, '本轮额度不足，请缩小分工或改为本地动作。', null);
      continue;
    }
    const attempts = ctx.turn.routes.filter((r) => r.id === node.id && r !== row);
    try {
      const selected = await chooseWorker(ctx, parent, node, attempts);
      Object.assign(row, selected);
      group.push({ node, row, job: assignment(node, row, current, attempts) });
      left -= node.calls;
    } catch (error) {
      reject(ctx, row, error);
    }
  }
  return group;
}

function completeWorker(ctx, parent, unit, result, current) {
  const { row, node } = unit;
  row.workerId = result.workerId;
  const ok = result.status === 'completed';
  if (ok && node.publish) {
    const adopted = adopt(ctx, { workerId: result.workerId, paths: node.outputs }, parent);
    row.files = adopted.map((f) => f.path);
  }
  finish(row, ok, result.verdict?.accept ? result.verdict.reason : result.answer || result.status, [
    result.evidence,
    row.files,
  ]);
  // Unknown model receipts can never trigger an automatic second charge.
  if (
    !ok &&
    node.retry &&
    !row.retry &&
    !result.unknown &&
    !result.verdict &&
    remaining(ctx, parent) >= node.calls &&
    ctx.turn.routes.length < 40
  ) {
    const next = schedule(ctx.turn, node, row);
    next.retry = true;
    current.set(node.id, next);
  }
}

async function parallel(ctx, parent, ready, current) {
  const group = await selectGroup(ctx, parent, ready, current);
  if (!group.length) return;
  for (const unit of group) activate(ctx, unit.row, current);
  try {
    const results = await ctx.delegate(
      group.map((item) => item.job),
      parent,
    );
    for (const [index, unit] of group.entries()) {
      try {
        completeWorker(ctx, parent, unit, results[index], current);
      } catch (error) {
        reject(ctx, unit.row, error);
      }
    }
  } catch (error) {
    for (const { row } of group) if (row.status === 'running') row.status = 'interrupted';
    if (error.fatal || error.drift || error.reconciliationRequired || ctx.signal.aborted) throw error;
    for (const { row } of group) if (row.status === 'interrupted') reject(ctx, row, error);
  } finally {
    ctx.persist();
  }
}

export async function route(ctx, a, parent) {
  const { plan, current } = revise(ctx, parent, a.tasks);
  const pending = (node) => ['queued', 'blocked'].includes(current.get(node.id).status);
  const ready = (node) => pending(node) && node.after.every((id) => current.get(id).status === 'passed');
  while (true) {
    ctx.signal.throwIfAborted();
    const next = [...plan.values()].filter(ready);
    if (!next.length) break;
    const tool = next.find((node) => node.kind === 'local');
    if (tool) await local(ctx, parent, tool, current.get(tool.id), current);
    else await parallel(ctx, parent, next, current);
  }
  for (const node of plan.values())
    if (pending(node)) {
      const row = current.get(node.id);
      row.status = 'blocked';
      row.detail = '等待 ' + node.after.filter((id) => current.get(id).status !== 'passed').join('、');
    }
  ctx.persist();
  const nodes = routeView(ctx.turn);
  const failed = nodes.filter((row) => row.status !== 'passed').map((row) => row.id);
  return {
    ok: !failed.length,
    failed,
    nodes,
    advice: failed.length
      ? '只提交要调整的失败节点，以相同 id 改用新方法。成功节点会复用，后续节点将在条件满足时继续。'
      : undefined,
  };
}

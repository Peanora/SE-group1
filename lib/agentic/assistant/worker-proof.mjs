import { digest } from '../workspace/library.mjs';

// Model-authored delegate payloads cannot pass themselves off as a routed job.
export const assignmentKey = Symbol('route');
export function contractFor(task, row, from) {
  return {
    id: task.id,
    needs: task.needs,
    ...(task.publish ? { publish: true } : {}),
    ...(row.role === 'review' ? { verdictRequired: true } : {}),
    inspect: row.role === 'review' ? [...new Set(from.flatMap((x) => x.files ?? []))] : [],
  };
}

const readingTools = new Set(['read', 'search', 'skill', 'check', 'compute', 'run', 'replace', 'copyImage']);
export async function observeAction(handler, ctx, action, agent, row) {
  if (!ctx.draft?.contract || !readingTools.has(action.tool)) return handler(ctx, action, agent);
  const seen = new Map();
  const result = await handler({ ...ctx, observe: (path, bytes) => seen.set(path, digest(bytes)) }, action, agent);
  if ((action.tool === 'read' && !result.text) || (action.tool === 'check' && !result.checks.length))
    return result;
  const reads = (ctx.draft.reads ??= []);
  for (const [path, hash] of seen) {
    if (!reads.some((item) => item.path === path && item.hash === hash))
      reads.push({ path, hash, step: row.id, tool: action.tool });
  }
  return result;
}

function used(draft, steps, name) {
  if (name === 'review') return draft.role === 'review';
  if (name === 'read') return !!draft.reads?.length;
  if (name === 'write') return !!draft.files.length;
  if (name === 'python' || name === 'node')
    return draft.runs?.some((r) => r.phase === 'tool' && r.status === 'passed' && r.command.startsWith(name));
  return steps.some((row) => row.tool === name && row.status === 'passed' && row.workerId === draft.id);
}

export function validateWork(ctx) {
  const { draft, turn } = ctx;
  if (!draft.contract) return;
  for (const name of draft.contract.needs)
    if (!used(draft, turn.steps, name)) throw Error('分工缺少实际执行证据 · ' + name);
  if (draft.contract.verdictRequired) {
    if (!draft.verdict) throw Error('独立复核缺少明确结论，请在检查后使用 verdict 并说明理由。');
    if (!draft.verdict.accept)
      throw Object.assign(Error('复核退回 · ' + draft.verdict.reason), { rejected: true });
  }
  checkReviewedFiles(ctx);
}

function checkReviewedFiles(ctx) {
  const { draft, turn } = ctx;
  const latest = ctx.ledger.latest([turn]);
  for (const path of draft.contract.inspect) {
    const actual = latest.get(path.slice(2))?.item.hash;
    if (!actual || !draft.reads?.some((item) => item.path === path && item.hash === actual))
      throw Error('复核必须读取前置节点的交付版本 ' + path);
  }
}

export function verdict(ctx, action) {
  const { draft } = ctx;
  if (!draft?.contract?.verdictRequired || draft.role !== 'review')
    throw Error('仅任务图中的独立复核者可以给出结论。');
  if (draft.verdict) throw Error('复核结论已经记录，需重新安排复核才能更改。');
  if (
    typeof action.accept !== 'boolean' ||
    typeof action.reason !== 'string' ||
    !action.reason.trim() ||
    action.reason.length > 1000
  )
    throw Error('请给出 accept 布尔值和具体的复核理由。');
  if (action.accept) checkReviewedFiles(ctx);
  draft.verdict = { accept: action.accept, reason: ctx.redact(action.reason.trim()) };
  return draft.verdict;
}

export function staleReview(turn, row) {
  const job = turn.workersLog.find((w) => w.id === row.workerId);
  if (!job?.contract?.verdictRequired) return false;
  const hashes = new Map(turn.files.map((f) => ['@/' + f.path, f.hash]));
  const inspected = new Set([
    ...job.contract.inspect,
    ...(job.reads ?? []).filter((r) => hashes.has(r.path)).map((r) => r.path),
  ]);
  return [...inspected].some((path) => !job.reads?.some((r) => r.path === path && r.hash === hashes.get(path)));
}
